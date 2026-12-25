import "server-only";
import { geminiConfigurado, geminiJSON, geminiTexto, usaOpenAI } from "@/lib/gemini";
import { carregarAcervo, perfumeDaLinha } from "@/lib/dados";
import { createClient, supabaseConfigurado } from "@/lib/supabase/server";
import { lerPagina, linkDePerfume, type Pagina } from "@/lib/pagina";
import { verificarParecidos } from "@/lib/verificar";
import { fotoConferida } from "@/lib/fotos";
import type { Perfume, Votos } from "@/lib/tipos";
import { NIVEIS_FIXACAO, NIVEIS_PROJECAO, chaveAcorde, concentracaoPT, generoPT, acordeConhecido, familiaAtlas, acordePT, acordePrincipal, horasDosVotos, metrosDosVotos, notaConhecida, notasPT, votosDe, temVotos } from "@/lib/normalizar";

export type Candidato = { nome: string; casa: string; concentracao: string; por: string; pct: number; link?: string; imagem?: string | null };
export type Identificacao = { lido: string[]; candidatos: Candidato[]; /** a busca usou IA (paga)? */ buscaIA?: boolean };
import { acharNoAcervo, buscarNoAcervo, fichaDoAcervo, guardarNoAcervo, notasSemTraducao, pontuar } from "@/lib/acervo-global";

export type FichaIA = Omit<Perfume, "id" | "clima"> & { revisar: string[]; completar?: boolean; fragrantica?: string };

const ACORDES_OK = "Frutado, Cítrico, Fresco, Aromático, Lavanda, Aquático, Mineral, Floral, Verde, Amadeirado, Oud, Esfumaçado, Couro, Patchouli, Incenso, Âmbar, Especiado, Almíscar, Tabaco, Baunilha, Doce, Gourmand, Mel, Café";
const ACORDE_PRINCIPAL = "Frutado, Cítrico, Aromático, Aquático, Floral, Verde, Amadeirado, Couro, Âmbar, Especiado, Baunilha";

function normal(s: string) { return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim(); }

/** Busca no catálogo local (sem IA ou como reforço). */
async function buscaLocal(texto: string): Promise<Candidato[]> {
  const { perfumes } = await carregarAcervo();
  // mesma nota da busca do acervo: palavras em qualquer ordem e tolerância a erro de digitação
  return [...perfumes.values()]
    .map((p) => ({ nome: p.nome, casa: p.casa, concentracao: (p.concentracao ?? "").toUpperCase(), por: "Encontrado no catálogo do Atlas", pct: pontuar(texto, p.nome, p.casa) }))
    .filter((c) => c.pct >= 40)
    .sort((a, b) => b.pct - a.pct)
    .slice(0, 3);
}

/** Lê nome e casa do endereço (Fragrantica e Parfumo usam /Casa/Nome-123). */
function doLink(url: string): Candidato | null {
  try {
    const u = new URL(url);
    const partes = u.pathname.split("/").filter(Boolean);
    const i = partes.findIndex((p) => /^perfume(s)?$/i.test(p));
    const seg = i >= 0 ? partes.slice(i + 1) : partes.slice(-2);
    if (seg.length < 2) return null;
    const limpa = (s: string) => decodeURIComponent(s).replace(/\.html?$/, "").replace(/-\d+$/, "").replace(/[-_]+/g, " ").trim();
    return { casa: limpa(seg[0]), nome: limpa(seg[1]), concentracao: "", por: `Lido do link (${u.hostname.replace("www.", "")})`, pct: 90, link: url };
  } catch {
    return null;
  }
}

const SCHEMA_ID = { type: "OBJECT", properties: { lido: { type: "ARRAY", items: { type: "STRING" } }, candidatos: { type: "ARRAY", items: { type: "OBJECT", properties: { nome: { type: "STRING" }, casa: { type: "STRING" }, concentracao: { type: "STRING" }, por: { type: "STRING" }, pct: { type: "INTEGER" }, link: { type: "STRING" } }, required: ["nome", "casa", "concentracao", "por", "pct"] } } }, required: ["lido", "candidatos"] };

/**
 * Descobre qual é o perfume. Para economizar a cota da IA:
 * link → lido do próprio endereço, sem IA; nome → catálogo primeiro, IA sem pesquisa só se precisar; foto → IA lendo a imagem.
 */
export async function identificar(modo: "foto" | "link" | "nome", texto?: string, foto?: { mime: string; base64: string }, rapido = false): Promise<Identificacao> {
  if (modo === "link" && texto) {
    const c = doLink(texto);
    if (c) {
      const local = await buscaLocal(`${c.nome} ${c.casa}`);
      const igual = local.find((x) => normal(x.nome) === normal(c.nome));
      return { lido: [], candidatos: [igual ? { ...igual, pct: 97, link: texto } : { ...c, pct: 95 }] };
    }
  }
  if (modo === "nome" && texto) {
    // ordem: coleção/catálogo → acervo global → só então IA paga (docs/DECISOES.md §16)
    const local = await buscaLocal(texto);
    const doAcervo = (await buscarNoAcervo(texto)).filter((a) => !local.some((l) => normal(l.nome) === normal(a.nome) && normal(l.casa) === normal(a.casa)))
      .map((a) => ({ nome: a.nome, casa: a.casa, concentracao: "", por: "Do acervo", pct: a.pct, link: a.fragrantica ?? undefined, imagem: fotoDoFragrantica(a.fragrantica) }));
    const juntos = [...local, ...doAcervo].sort((a, b) => b.pct - a.pct).slice(0, 5);
    // enquanto digita: sem gastar IA; e se o acervo/catálogo já achou com segurança, também não
    if (rapido || !geminiConfigurado() || juntos.some((c) => c.pct >= 90)) return { lido: [], candidatos: juntos, buscaIA: false };
  }
  if (geminiConfigurado()) {
    try {
      if (modo === "foto" && foto) {
        const lida = await geminiJSON<Identificacao>(
          [{ text: `Identifique o perfume da foto. Leia o que estiver escrito no frasco e descreva frasco e tampa. Dê até 3 candidatos, do mais provável ao menos, com a confiança em %. Em "por", explique em poucas palavras por que (ex.: "Rótulo e frasco batem com a foto", "Mesmo frasco da casa, rótulo diferente"). Concentração em maiúsculas (ex.: EAU DE PARFUM). Responda em português.` }, { inlineData: { mimeType: foto.mime, data: foto.base64 } }],
          { schema: SCHEMA_ID },
        );
        // o que foi lido no rótulo e está no acervo ganha link e foto sem pesquisa
        const cands = await Promise.all((lida.candidatos ?? []).map(async (x) => {
          const a = x?.nome ? await acharNoAcervo(x.nome, x.casa) : null;
          return a ? { ...x, por: `${x.por} · do acervo`, link: a.fragrantica ?? x.link, imagem: fotoDoFragrantica(a.fragrantica) } : x;
        }));
        return { ...lida, candidatos: cands, buscaIA: true };
      }
      if (usaOpenAI() && texto) {
        // modelo leve com pesquisa: só a lista de opções, a ficha vem depois que a pessoa escolhe
        const r = await geminiJSON<Identificacao>([{ text: `O usuário procura o perfume: "${texto}". Pesquise no Fragrantica (fragrantica.com.br ou fragrantica.com) e liste de 1 a 5 perfumes que existem de verdade e que ele pode querer dizer, do mais provável ao menos. Inclua as versões parecidas da mesma linha (ex.: EDP, Intense, Elixir) quando existirem. Para cada um: nome sem a casa, casa, concentração (em maiúsculas), em "por" um motivo curto em português (ex.: "Nome e casa iguais", "Mesma linha, outra versão"), a confiança em "pct" (0 a 100) e em "link" o endereço da página dele no Fragrantica.` }], { schema: SCHEMA_ID, pesquisar: true, leve: true, maxBuscas: 2, tarefa: "identificar_nome" });
        const lista = (r.candidatos ?? []).filter((x) => x?.nome).slice(0, 5).map((x) => ({ ...x, link: x.link && /fragrantica\./i.test(x.link) ? x.link : undefined, imagem: fotoDoFragrantica(x.link) }));
        if (lista.length) return { lido: [], candidatos: lista, buscaIA: true };
      }
      const r = await geminiJSON<Identificacao>([{ text: `O usuário digitou ou falou: "${texto}". Liste até 3 perfumes que existem de verdade e que ele pode querer dizer, do mais provável ao menos, com nome, casa e concentração (em maiúsculas). Em "por", um motivo curto em português. Se não reconhecer, devolva a lista vazia.` }], { schema: SCHEMA_ID, leve: true });
      if (r.candidatos?.length) return { ...r, buscaIA: true };
    } catch (e) {
      console.error("identificar", e);
    }
  }
  return { lido: [], candidatos: texto ? await buscaLocal(texto) : [] };
}

const N = { type: "NUMBER" }, T = { type: "STRING" }, L = { type: "ARRAY", items: { type: "STRING" } };
const SCHEMA_FICHA = {
  type: "OBJECT",
  properties: {
    nome: T, casa: T, ano: { type: "INTEGER" }, concentracao: T, perfumistas: L, familia: T, acorde: T, genero: T, pais: T, descricao: T,
    notas: { type: "OBJECT", properties: { saida: L, coracao: L, fundo: L }, required: ["saida", "coracao", "fundo"] },
    acordes: { type: "ARRAY", items: { type: "OBJECT", properties: { nome: T, valor: N }, required: ["nome", "valor"] } },
    fixacaoH: N, projecaoM: N,
    votos: {
      type: "OBJECT",
      properties: {
        total: { type: "INTEGER" }, fixacao: { type: "ARRAY", items: N }, projecao: { type: "ARRAY", items: N },
        estacoes: { type: "OBJECT", properties: { primavera: N, verao: N, outono: N, inverno: N }, required: ["primavera", "verao", "outono", "inverno"] },
        dia: N, noite: N, ocasioes: { type: "ARRAY", items: { type: "OBJECT", properties: { nome: T, v: N }, required: ["nome", "v"] } },
        origem: { type: "STRING", enum: ["fragrantica", "estimativa"] },
      },
      required: ["total", "fixacao", "projecao", "estacoes", "dia", "noite", "ocasioes", "origem"],
    },
    forma: { type: "STRING", enum: ["alto", "ret", "redondo", "largo"] }, tampa: T, imagem: T,
    fontes: { type: "ARRAY", items: { type: "OBJECT", properties: { nome: T, url: T, oQue: T }, required: ["nome", "oQue"] } },
    revisar: L,
    mesmaCasa: { type: "ARRAY", items: { type: "OBJECT", properties: { nome: T, link: T }, required: ["nome", "link"] } },
    parecidos: { type: "ARRAY", items: { type: "OBJECT", properties: { nome: T, casa: T, tipo: { type: "STRING", enum: ["inspirou", "clone", "parecido"] }, pct: { type: "INTEGER" }, fonte: T, trecho: T, link: T }, required: ["nome", "casa", "tipo", "pct", "fonte", "trecho", "link"] } },
  },
  required: ["nome", "casa", "familia", "acorde", "notas", "acordes", "votos", "forma", "tampa", "fontes", "revisar"],
};

// a ficha principal não procura parecidos nem a mesma casa (isso vem na segunda etapa, em segundo plano)
const { parecidos: _p, mesmaCasa: _m, ...PROPS_PRINCIPAIS } = SCHEMA_FICHA.properties;
void _p; void _m;
// ficha enxuta: sem perfumistas, fontes, ocasiões e frasco desenhado (o cadastro responde mais rápido)
const { perfumistas: _pf, fontes: _fo, forma: _fm, tampa: _tp, imagem: _im, votos: VOTOS_COMPLETO, ...PROPS_ENXUTAS } = PROPS_PRINCIPAIS;
void _pf; void _fo; void _fm; void _tp; void _im;
const { ocasioes: _oc, ...PROPS_VOTOS } = VOTOS_COMPLETO.properties;
void _oc;
const SCHEMA_PRINCIPAL = {
  ...SCHEMA_FICHA,
  properties: { ...PROPS_ENXUTAS, votos: { ...VOTOS_COMPLETO, properties: PROPS_VOTOS, required: VOTOS_COMPLETO.required.filter((x) => x !== "ocasioes") }, fragrantica: { type: "STRING" } },
  required: SCHEMA_FICHA.required.filter((x) => !["forma", "tampa", "fontes"].includes(x)),
};

const REGRA_PARECIDOS = `COMO MONTAR OS PARECIDOS (faça as duas buscas):
A) Descubra se este perfume é inspirado num original famoso (ex.: Pacific Aura → Louis Vuitton Pacific Chill). Se for, o original entra com tipo "inspirou".
B) Pesquise os CLONES e alternativas desse original: busque "<original> clone", "<original> dupe", "<original> alternative", "contratipo <original>" no Fragrantica, Parfumo, Reddit, YouTube, blogs e lojas de contratipos árabes. Cada perfume apontado como clone/alternativa do original entra com tipo "clone" (ex.: para o Pacific Chill, perfumes como Rare Reef da Afnan, Elliur da Bidaya Parfums, Jean Lowe Vibe da Maison Alhambra).
C) Copie também a lista "Este Perfume me Lembra do" ("This perfume reminds me of") da página deste perfume no Fragrantica; os que ainda não estiverem na lista entram com tipo "parecido".
D) NUNCA use a lista "Quem gosta deste, também gosta de" ("People who like this also like"), e nunca inclua um perfume só por ser da mesma família ou também ser cítrico/fresco.
E) Junte tudo sem repetir, de 8 a 15 perfumes, do mais parecido ao menos. "pct": semelhança de 60 a 99 segundo as fontes (o original e os clones mais citados no topo).
F) "fonte": o endereço da página onde a relação aparece (lista de clones, resenha, vídeo, a página do Fragrantica); "trecho": a frase dessa página que cita o perfume (ex.: "Elliur is a great Pacific Chill clone"). Será conferido abrindo a página.
G) "link": o endereço da página DO PARECIDO no Fragrantica (ex.: https://www.fragrantica.com/perfume/Bidaya-Parfums/Elliur-12345.html), para mostrar a foto do frasco. Vazio se não achar.`;

/** O link do Fragrantica é mesmo deste perfume? (o nome precisa estar no endereço) */
const linkBate = (url: string | null | undefined, nome: string) => Boolean(url && normal(decodeURIComponent(url).replace(/[-_/]+/g, " ")).includes(normal(nome)));

const fotoDoFragrantica = (url?: string | null) => {
  const id = url?.match(/fragrantica\.com(?:\.br)?\/perfume\/[^?#]*-(\d+)\.html/i)?.[1];
  return id ? `https://fimgs.net/mdimg/perfume/375x500.${id}.jpg` : null;
};

const OCASIOES = [{ nome: "Trabalho", v: 50 }, { nome: "Dia a dia", v: 50 }, { nome: "Encontro", v: 50 }, { nome: "Festa", v: 50 }, { nome: "Formal", v: 50 }, { nome: "Esporte", v: 50 }];
const FAMILIA: Record<string, string> = { aromatic: "Aromático", aquatic: "Aquático", woody: "Amadeirado", floral: "Floral", fruity: "Frutado", chypre: "Chipre", oriental: "Oriental", amber: "Âmbar", citrus: "Cítrico", fougere: "Fougère", "fougère": "Fougère", leather: "Couro", gourmand: "Gourmand", spicy: "Especiado", green: "Verde", musky: "Almiscarado", vanilla: "Baunilha" };

/** Vetores que já apareceram em prompts antigos e não podem ser aceitos como dado pesquisado. */
type VetoresVotos = { fixacao?: number[] | null; projecao?: number[] | null };
const assinaturaVotos = (v?: number[] | null) => (v ?? []).map((x) => Math.round(Number(x) || 0)).join(",");
const PACIFIC_FIXACAO = "42,194,855,179,23";
const PACIFIC_PROJECAO = "120,610,240,35";
function votosSuspeitos(v?: VetoresVotos | null, nome = "", casa = "") {
  const fx = assinaturaVotos(v?.fixacao), pj = assinaturaVotos(v?.projecao);
  if (fx === "0,0,100,0,0" || fx === "5,15,55,20,5") return true;
  const copiaPacific = fx === PACIFIC_FIXACAO && pj === PACIFIC_PROJECAO;
  const ePacificAura = normal(nome) === "pacific aura" && normal(casa).includes("rayhaan");
  return copiaPacific && !ePacificAura;
}
const votosVazios = (base?: Votos): Votos => ({
  total: base?.total ?? 0,
  fixacao: [0, 0, 0, 0, 0],
  projecao: [0, 0, 0, 0],
  estacoes: base?.estacoes ?? { primavera: 0, verao: 0, outono: 0, inverno: 0 },
  dia: base?.dia ?? 0, noite: base?.noite ?? 0, ocasioes: base?.ocasioes ?? [], origem: "estimativa",
});
function invalidarVotos(f: FichaIA): FichaIA {
  const revisar = new Set(f.revisar ?? []); revisar.add("votos");
  return { ...f, votos: votosVazios(f.votos), fixacaoH: undefined, projecaoM: undefined, revisar: [...revisar], completar: true };
}
async function votosDuplicadosNoAcervo(nome: string, casa: string, votos?: VetoresVotos & { total?: number | null; origem?: "fragrantica" | "estimativa" | "acervo" | null }) {
  const ePacificAura = normal(nome) === "pacific aura" && normal(casa).includes("rayhaan");
  if (ePacificAura || votos?.origem !== "fragrantica" || !Number(votos?.total) || !temVotos(votos?.fixacao ?? undefined) || !temVotos(votos?.projecao ?? undefined)) return false;
  const fx = assinaturaVotos(votos.fixacao), pj = assinaturaVotos(votos.projecao), total = Number(votos.total);
  const acervo = await carregarAcervo();
  return acervo.colecao.some(({ perfume: p }) => {
    if (normal(p.nome) === normal(nome) && normal(p.casa) === normal(casa)) return false;
    if (p.votos?.origem !== "fragrantica" || !Number(p.votos.total) || Number(p.votos.total) !== total) return false;
    return assinaturaVotos(p.votos.fixacao) === fx && assinaturaVotos(p.votos.projecao) === pj;
  });
}

/** Deixa a ficha no padrão do Fragrantica Brasil e corrige números inconsistentes. */
function finalizar(f: FichaIA): FichaIA {
  const revisar = new Set(f.revisar ?? []);
  const notas = { saida: notasPT(f.notas?.saida), coracao: notasPT(f.notas?.coracao), fundo: notasPT(f.notas?.fundo) };
  const num = (x: unknown) => parseFloat(String(x ?? "").replace(",", ".").replace("%", "")) || 0;
  const brutos = (f.acordes ?? []).map((a) => { const o = a as unknown as Record<string, unknown>; return { nome: acordePT(String(o.nome ?? o.name ?? "")), valor: num(o.valor ?? o.value ?? o.forca ?? o.width) }; });
  const escala = Math.max(...brutos.map((a) => a.valor), 0) <= 1 ? 100 : 1; // veio de 0 a 1
  let acordes = brutos.map((a) => ({ nome: a.nome, valor: Math.max(0, Math.min(100, Math.round(a.valor * escala))) })).filter((a, i, l) => a.nome && l.findIndex((x) => x.nome === a.nome) === i);
  if (acordes.length && acordes.every((a) => !a.valor)) acordes = acordes.map((a, i) => ({ ...a, valor: Math.max(30, 100 - i * 12) }));
  // uma só família, dentre as 8 do Atlas
  const familia = familiaAtlas((f.familia ?? "").split(/\s+/).map((w) => FAMILIA[w.toLowerCase()] ?? w).join(" "), acordes[0]?.nome);
  const brutoSuspeito = votosSuspeitos(f.votos, f.nome, f.casa);
  const votosLidos = brutoSuspeito ? null : votosDe(f.votos as Partial<Votos>, f.votos?.ocasioes?.length ? f.votos.ocasioes : OCASIOES);
  const votos = votosLidos ?? null;
  if (!votos || !temVotos(votos.fixacao) || !temVotos(votos.projecao)) revisar.add("votos");
  return {
    ...f,
    notas, acordes, familia,
    pais: /desconhecid|unknown|n\/a|^-$/i.test(f.pais ?? "") ? "" : f.pais,
    concentracao: concentracaoPT(f.concentracao),
    acorde: acordes[0] ? acordePrincipal(acordes[0].nome) : f.acorde,
    votos: votos ?? votosVazios(f.votos),
    fixacaoH: votos && temVotos(votos.fixacao) ? horasDosVotos(votos.fixacao) : undefined,
    projecaoM: votos && temVotos(votos.projecao) ? metrosDosVotos(votos.projecao) : undefined,
    revisar: [...revisar],
    mesmaCasa: (f.mesmaCasa ?? []).filter((x, i, l) => x?.nome && normal(x.nome) !== normal(f.nome ?? "") && l.findIndex((y) => normal(y.nome) === normal(x.nome)) === i).slice(0, 8)
      .map((x) => ({ nome: x.nome, link: x.link && /fragrantica\./i.test(x.link) ? x.link : null, imagem: fotoDoFragrantica(x.link) })),
    parecidos: (f.parecidos ?? []).filter((x) => x?.nome && x?.casa && x.nome.toLowerCase() !== (f.nome ?? "").toLowerCase() && (Number(x.pct) || 70) >= 60).slice(0, 15).map((x) => ({ ...x, pct: Math.max(40, Math.min(99, Math.round(Number(x.pct) || 70))) })),
  };
}

/** Último erro da IA ao montar a ficha (aparece na tela e no diagnóstico). */
export let ultimoErroFicha = "";

export async function gerarFicha(c: { nome: string; casa: string; concentracao?: string; link?: string }): Promise<FichaIA | null> {
  // ficha salva primeiro (caminho rápido): se já existe, devolve sem carregar o acervo inteiro
  const salva = await fichaSalva(c.nome, c.casa);
  if (salva) return { ...salva, reaproveitada: true };
  const { perfumes } = await carregarAcervo();
  const local = [...perfumes.values()].find((p) => normal(p.nome) === normal(c.nome) && normal(p.casa) === normal(c.casa));
  // acervo global: ficha sem IA (só traduz nota que sobrou em inglês, com o modelo leve)
  const doAcervo = await acharNoAcervo(c.nome, c.casa);
  const fa = doAcervo ? fichaDoAcervo(doAcervo) : null;
  if (fa) return { ...(geminiConfigurado() && notasSemTraducao(doAcervo!).length ? await traduzirSobras(fa) : fa), fonteFicha: "acervo" };
  if (geminiConfigurado()) {
    ultimoErroFicha = "";
    const alvo = `"${c.nome}"${c.casa ? ` da casa "${c.casa}"` : ""}${c.concentracao ? ` (${c.concentracao})` : ""}`;
    if (usaOpenAI()) {
      // fora do acervo: pesquisa paga e o resultado entra no acervo para a próxima vez sair de graça
      const f = await fichaChatGPT(c, alvo, local);
      if (f) await guardarNoAcervo({ ...f, fragrantica: c.link ?? f.fragrantica });
      return f ? { ...f, fonteFicha: "ia" } : f;
    }
    // 1) a página do link, lida direto (dados reais e a foto oficial)
    let pagina: Pagina | null = c.link ? await lerPagina(c.link) : null;
    // 2) pesquisa na internet, se não houver página ou para completar
    let pesquisa = "";
    if (!pagina) try {
      pesquisa = await geminiTexto([{ text: `Abra a página do perfume ${alvo}${c.link ? ` (${c.link})` : ""} e copie os dados DE LÁ. Use o Fragrantica, o Parfumo e o site oficial da marca.
IMPORTANTE: copie a pirâmide exatamente como está na página — as notas de saída, coração e fundo com os nomes que aparecem lá, sem acrescentar, tirar nem trocar nenhuma. Se não conseguir abrir a página de verdade, NÃO invente nada de memória: escreva "não consegui abrir a página" e deixe as notas e os votos em branco.
Anote só o que estiver mesmo na página: ano, concentração, perfumistas, família olfativa, gênero, país da casa, as notas de saída/coração/fundo, acordes principais com a força de cada um (0 a 100), votos da comunidade (fixação, projeção, estações, dia e noite, ocasiões), número de votos, formato e cor da tampa do frasco.
No fim, escreva o endereço completo da página do perfume no Fragrantica (linha "FRAGRANTICA: https://...").` }], { pesquisar: true, temperatura: 0.1 });
    } catch (e) {
      ultimoErroFicha = `pesquisa: ${e instanceof Error ? e.message.slice(0, 160) : e}`;
      console.error("gerarFicha pesquisa", e);
    }
    if (!pagina && pesquisa) {
      const link = linkDePerfume(pesquisa);
      if (link) pagina = await lerPagina(link);
    }
    // sem fonte nenhuma, não inventa: avisa
    if (!pagina && !pesquisa) {
      ultimoErroFicha = ultimoErroFicha || "sem fonte para consultar";
      if (local) { const { id: _i, clima: _c, ...resto } = local; void _i; void _c; return { ...resto, revisar: [] }; }
      return null;
    }
    // 3) organiza no formato da ficha, só com o que veio das fontes
    try {
      const f = await geminiJSON<FichaIA>([{ text: `Monte a ficha do perfume ${alvo} usando SOMENTE as fontes abaixo. Não invente: o que não estiver nas fontes fica vazio (ou 0) e entra em "revisar".
${pagina ? `\n=== PÁGINA ${pagina.url} ===\n${pagina.texto}\n` : ""}${pesquisa ? `\n=== PESQUISA ===\n${pesquisa}\n` : ""}
Regras:
- Tudo em português do Brasil, inclusive os nomes das notas ("Bergamota", "Almíscar", "Baunilha", "Âmbar cinzento").
- "acorde" é o principal, um de: ${ACORDE_PRINCIPAL}.
- Cada item de "acordes" usa um destes nomes: ${ACORDES_OK}. Valor de 0 a 100 (no Fragrantica, a largura da barra).
- fixacaoH em horas (ex.: 7.5) e projecaoM em metros (ex.: 1.4).
- votos.fixacao: 5 porcentagens (muito fraca, fraca, moderada, duradoura, muito longa). votos.projecao: 4 (íntima, moderada, forte, enorme). Estações, dia e noite de 0 a 100.
- ocasioes: Trabalho, Dia a dia, Encontro, Festa, Formal e Esporte, de 0 a 100.
- descricao: 1 ou 2 frases curtas, sem exagero. genero: Masculino, Feminino ou Unissex.
- forma do frasco: alto, ret, redondo ou largo. tampa: cor em hex (#RRGGBB).
- fontes: os sites usados e o que veio de cada um.` }], { schema: SCHEMA_FICHA, temperatura: 0.1, leve: Boolean(pagina) });
      const imagem = pagina?.imagem ?? (f.imagem && /^https:\/\/fimgs\.net\//.test(f.imagem) ? f.imagem : null);
      const fontes = f.fontes?.length ? f.fontes : pagina ? [{ nome: new URL(pagina.url).hostname.replace("www.", ""), url: pagina.url, oQue: "notas, acordes e votos" }] : [];
      return finalizar({ ...f, perfumistas: f.perfumistas ?? [], revisar: f.revisar ?? [], fontes, forma: f.forma ?? "ret", tampa: /^#[0-9a-f]{6}$/i.test(f.tampa ?? "") ? f.tampa : "#141B18", imagem });
    } catch (e) {
      ultimoErroFicha = `${ultimoErroFicha ? ultimoErroFicha + " · " : ""}ficha: ${e instanceof Error ? e.message.slice(0, 160) : e}`;
      console.error("gerarFicha", e);
    }
  }
  if (local) {
    const { id: _id, clima: _c, ...resto } = local;
    void _id; void _c;
    return { ...resto, revisar: [] };
  }
  return null;
}

/** Ficha que já existe no banco (cadastrada antes): reaproveita sem gastar IA. */
async function fichaSalva(nome: string, casa: string): Promise<FichaIA | null> {
  if (!supabaseConfigurado() || !nome) return null;
  try {
    const sb = await createClient();
    let q = sb.from("perfumes").select("*").ilike("nome", nome.trim());
    if (casa) q = q.ilike("casa", casa.trim());
    const { data } = await q.limit(1).maybeSingle();
    if (!data || !(data.notas_saida as string[] | null)?.length) return null;
    // só reaproveita ficha completa (acordes com força e votos); senão, pesquisa de novo
    const ac = (data.acordes as { valor: number }[] | null) ?? [];
    const fx = (data.votos as { fixacao?: number[]; projecao?: number[] } | null)?.fixacao ?? [];
    const pj = (data.votos as { fixacao?: number[]; projecao?: number[] } | null)?.projecao ?? [];
    if (!ac.some((a) => a.valor > 0) || !fx.some((x) => x > 0) || votosSuspeitos({ fixacao: fx, projecao: pj }, nome, casa) || await votosDuplicadosNoAcervo(nome, casa, (data.votos as Votos | null) ?? undefined)) return null;
    const { id: _i, clima: _c, ...p } = perfumeDaLinha(data);
    void _i; void _c;
    return { ...p, revisar: p.revisar ?? [] };
  } catch {
    return null;
  }
}

/**
 * Segunda etapa, pedida pela tela depois que a ficha já apareceu (o cadastro não espera por ela):
 * perfumes da mesma casa sempre; votos só se faltaram. As duas pesquisas rodam ao mesmo tempo.
 */
/**
 * `forte`: usa o modelo da ficha em vez do leve. `soReal`: só aceita contagem real do Fragrantica
 * (nada de estimativa). Os dois são usados na limpeza histórica dos votos.
 */
/**
 * Ficha que veio do acervo: a IA completa TUDO o que o acervo deixou vazio (docs/DECISOES.md §23):
 * fixação e projeção (o principal: o lote quase nunca traz), ano, concentração, gênero, país, descrição, camadas da pirâmide vazias, acordes (ou a força
 * dos que já estão), "quando usar", contagem de votos e o link do Fragrantica (que dá a foto).
 * Nunca troca o que já estava preenchido nem o que o Willian escolheu. Uma chamada; modelo leve, a não
 * ser quando falta fixação/projeção, pirâmide ou acordes (aí o modelo da ficha, que lê melhor a página).
 * Fixação e projeção: primeiro a contagem de votos; se não vier, pelo menos o nível mais votado.
 */
async function completarDoAcervo(f: FichaIA): Promise<FichaIA> {
  const vazioQuando = !f.votos?.estacoes || Object.values(f.votos.estacoes).every((x) => !x);
  const semContagem = !f.votos?.fixacao?.some((x) => x > 0);
  const camadasVazias = (["saida", "coracao", "fundo"] as const).filter((k) => !f.notas?.[k]?.length);
  const semAcordes = !f.acordes?.length;
  // acordes do acervo vêm só com a ordem (força inventada pela posição): pede a largura real da barra
  const forcaInventada = !semAcordes && f.acordes.every((a, i) => a.valor === Math.max(30, 100 - i * 12));
  const falta = [
    !f.ano && "ano (ano de lançamento)",
    !f.concentracao && "concentracao (como aparece na página)",
    !f.genero && "genero (para homens, para mulheres ou compartilhável)",
    !f.pais && "pais (país da marca, em português)",
    !f.descricao && "descricao (UMA frase de até 15 palavras sobre o cheiro, em português)",
    camadasVazias.length > 0 && `notas da pirâmide: ${camadasVazias.map((k) => ({ saida: "saida (topo)", coracao: "coracao (meio)", fundo: "fundo (base)" })[k]).join(", ")}; em português`,
    (semAcordes || forcaInventada) && "acordes: TODOS os \"Principais acordes\" da página do Fragrantica, na mesma ordem (do maior para o menor), com valor = largura da barra de 0 a 100 (o primeiro é 100; os outros, proporcionais ao tamanho da barra)",
    vazioQuando && "estacoes (votos de primavera, verao, outono, inverno, de 0 a 100) e dia e noite (de 0 a 100), das barras do Fragrantica. Se o perfume ainda não tem esses votos, estime pelas resenhas e pelas notas (ex.: fresco e cítrico pede verão e dia) e use origemQuando = \"estimativa\"; se veio das barras, origemQuando = \"fragrantica\"",
    semContagem && "fixacao: as 5 contagens de votos de Longevidade/Longevity na ordem [muito fraca, fraca, moderada, longa, eterna]; projecao: as 4 contagens de Rastro/Sillage na ordem [íntima, moderada, forte, enorme]; total de votos",
    semContagem && "nivelFixacao (a barra de Longevidade com MAIS votos: Muito fraca, Fraca, Moderada, Longa ou Eterna) e nivelProjecao (a barra de Rastro com MAIS votos: Íntima, Moderada, Forte ou Enorme). Se o perfume é novo e o Fragrantica ainda não tem votos, leia resenhas (Parfumo, lojas, vídeos) e dê o nível que elas indicam, com origemNivel = \"estimativa\"; se veio das barras do Fragrantica, origemNivel = \"fragrantica\"",
    !f.fragrantica && "link (endereço da página do perfume no Fragrantica)",
  ].filter(Boolean) as string[];
  if (!falta.length || !geminiConfigurado()) return { ...f, completar: false };
  type Falta = {
    ano?: number | null; concentracao?: string | null; genero?: string | null; pais?: string | null; descricao?: string | null;
    saida?: string[] | null; coracao?: string[] | null; fundo?: string[] | null; acordes?: { nome: string; valor: number }[] | null;
    estacoes?: { primavera?: number; verao?: number; outono?: number; inverno?: number } | null; dia?: number | null; noite?: number | null;
    fixacao?: number[] | null; projecao?: number[] | null; total?: number | null; link?: string | null;
    nivelFixacao?: string | null; nivelProjecao?: string | null; origemNivel?: "fragrantica" | "estimativa" | null; origemQuando?: "fragrantica" | "estimativa" | null;
  };
  const NUM = { type: "NUMBER" }, TXT = { type: "STRING" }, LISTA = { type: "ARRAY", items: TXT };
  const SCHEMA_FALTA = { type: "OBJECT", properties: {
    ano: { type: "INTEGER" }, concentracao: TXT, genero: TXT, pais: TXT, descricao: TXT, saida: LISTA, coracao: LISTA, fundo: LISTA,
    acordes: { type: "ARRAY", items: { type: "OBJECT", properties: { nome: TXT, valor: NUM }, required: ["nome", "valor"] } },
    estacoes: { type: "OBJECT", properties: { primavera: NUM, verao: NUM, outono: NUM, inverno: NUM }, required: [] }, dia: NUM, noite: NUM,
    fixacao: { type: "ARRAY", items: NUM }, projecao: { type: "ARRAY", items: NUM }, total: { type: "INTEGER" }, link: TXT,
    nivelFixacao: { type: "STRING", enum: NIVEIS_FIXACAO.map((n) => n.nome) }, nivelProjecao: { type: "STRING", enum: NIVEIS_PROJECAO.map((n) => n.nome) }, origemNivel: { type: "STRING", enum: ["fragrantica", "estimativa"] }, origemQuando: { type: "STRING", enum: ["fragrantica", "estimativa"] },
  }, required: [] };
  const alvo = `"${f.nome}" da casa "${f.casa}"`;
  const pesado = semContagem || camadasVazias.length > 0 || semAcordes;
  let erro = "";
  const x = await geminiJSON<Falta>([{ text: `Abra a página do perfume ${alvo} no Fragrantica${f.fragrantica ? ` (${f.fragrantica})` : ""} e copie só estes campos:\n- ${falta.join("\n- ")}\nCopie da página (se o Fragrantica não tiver, use o Parfumo ou o site da marca); o que não encontrar fica null. Não estime e não copie números desta instrução.` }],
    { schema: SCHEMA_FALTA, pesquisar: true, leve: !pesado, tempo: 75000, maxBuscas: pesado ? 3 : 2, tarefa: "completar_acervo" }).catch((e) => { erro = e instanceof Error ? e.message : String(e); console.error("[atlas:completar_acervo]", f.nome, erro); return {} as Falta; });
  const out: FichaIA = { ...f, completar: false, notas: { ...f.notas } };
  const tira = (k: string) => { out.revisar = (out.revisar ?? []).filter((r) => r !== k); };
  const ano = Number(x.ano);
  if (!out.ano && ano >= 1700 && ano <= new Date().getFullYear() + 1) { out.ano = ano; tira("ano"); }
  if (!out.concentracao && x.concentracao) { out.concentracao = concentracaoPT(x.concentracao); tira("concentracao"); }
  if (!out.genero && generoPT(x.genero)) { out.genero = generoPT(x.genero); tira("genero"); }
  if (!out.pais && x.pais?.trim()) { out.pais = x.pais.trim(); tira("pais"); }
  if (!out.descricao && x.descricao) out.descricao = x.descricao.split(/\s+/).slice(0, 15).join(" ");
  for (const k of camadasVazias) { const l = notasPT(x[k] ?? []); if (l.length) out.notas[k] = l; }
  const lidosAc = (x.acordes ?? []).map((a) => ({ nome: acordePT(String(a?.nome ?? "")), valor: Math.max(0, Math.min(100, Math.round(Number(a?.valor) <= 1 ? Number(a?.valor) * 100 : Number(a?.valor)))) })).filter((a) => a.nome && a.valor > 0);
  if (semAcordes && lidosAc.length) {
    out.acordes = lidosAc.filter((a, i, l) => l.findIndex((y) => chaveAcorde(y.nome) === chaveAcorde(a.nome)) === i).slice(0, 10);
    out.acorde = acordePrincipal(out.acordes[0].nome);
    if (!f.familia) out.familia = familiaAtlas(out.acordes.map((a) => a.nome).join(" "), out.acordes[0].nome);
  } else if (forcaInventada && lidosAc.length >= 3) {
    // a lista do acervo continua a mesma; só a força muda. Primeiro pelo nome; o que não casar, pela posição
    // (o acervo e o Fragrantica listam os acordes na mesma ordem, do maior para o menor)
    const forca = new Map(lidosAc.map((a) => [chaveAcorde(a.nome), a.valor]));
    const ordem = lidosAc.map((a) => a.valor).sort((a, b) => b - a);
    // escada perfeita (100, 90, 80… ou 100, 88, 76…) não é barra lida, é número inventado: descarta
    const passos = ordem.slice(1).map((v, i) => ordem[i] - v);
    const inventada = ordem.every((v, i) => v === Math.max(30, 100 - i * 12)) || (ordem.length >= 4 && passos.every((d) => Math.abs(d - passos[0]) <= 1));
    if (!inventada) {
      out.acordes = f.acordes.map((a, i) => ({ ...a, valor: forca.get(chaveAcorde(a.nome)) ?? ordem[i] ?? Math.max(10, ordem[ordem.length - 1] - 5 * (i - ordem.length + 1)) }));
      out.acordes.sort((a, b) => b.valor - a.valor);
    }
  }
  if (!out.fragrantica && x.link && /fragrantica\.com(\.br)?\/perfume\//i.test(x.link)) {
    out.fragrantica = x.link;
    const id = x.link.match(/-(\d+)\.html/)?.[1];
    if (!out.imagem && id) out.imagem = `https://fimgs.net/mdimg/perfume/375x500.${id}.jpg`;
  }
  const lidos = votosDe({ total: x.total ?? 0, fixacao: x.fixacao ?? undefined, projecao: x.projecao ?? undefined, estacoes: x.estacoes ?? undefined, dia: x.dia ?? undefined, noite: x.noite ?? undefined, origem: "fragrantica" } as unknown as Partial<Votos>, OCASIOES);
  if (lidos) {
    const v: Votos = { ...(out.votos ?? { total: 0, fixacao: [0, 0, 0, 0, 0], projecao: [0, 0, 0, 0], estacoes: { primavera: 0, verao: 0, outono: 0, inverno: 0 }, dia: 0, noite: 0, ocasioes: [] }) };
    if (vazioQuando && Object.values(lidos.estacoes).some((n) => n > 0)) { v.estacoes = lidos.estacoes; v.dia = lidos.dia; v.noite = lidos.noite; if (x.origemQuando === "estimativa") v.quandoEstimado = true; }
    const contagemBoa = semContagem && temVotos(lidos.fixacao) && temVotos(lidos.projecao) && !votosSuspeitos(lidos, f.nome, f.casa);
    if (contagemBoa) {
      Object.assign(v, { fixacao: lidos.fixacao, projecao: lidos.projecao, total: lidos.total, origem: "fragrantica" });
      out.fixacaoH = horasDosVotos(lidos.fixacao); out.projecaoM = metrosDosVotos(lidos.projecao); tira("votos");
    }
    out.votos = v;
  }
  // sem a contagem, vale o nível mais votado (o mesmo dado que o lote do acervo traria)
  if (semContagem && !temVotos(out.votos?.fixacao)) {
    const nf = NIVEIS_FIXACAO.find((n) => n.nome === x.nivelFixacao), np = NIVEIS_PROJECAO.find((n) => n.nome === x.nivelProjecao);
    const v: Votos = { ...(out.votos ?? { total: 0, fixacao: [0, 0, 0, 0, 0], projecao: [0, 0, 0, 0], estacoes: { primavera: 0, verao: 0, outono: 0, inverno: 0 }, dia: 0, noite: 0, ocasioes: [] }) };
    // nível que veio do acervo como estimativa (calculado, não votado) cede lugar ao nível lido no Fragrantica
    const trocaEstimado = Boolean(v.estimado) && x.origemNivel === "fragrantica";
    const usaF = nf && (!v.nivelFixacao || trocaEstimado), usaP = np && (!v.nivelProjecao || trocaEstimado);
    if (usaF) { v.nivelFixacao = nf!.nome; out.fixacaoH = nf!.h; v.origem = "acervo"; }
    if (usaP) { v.nivelProjecao = np!.nome; out.projecaoM = np!.m; v.origem = "acervo"; }
    if (usaF || usaP) { v.estimado = x.origemNivel === "estimativa" ? true : undefined; out.votos = v; tira("votos"); }
  }
  // marca como completada só quando a IA respondeu; se falhou, a próxima abertura da ficha tenta de novo
  if (!erro && out.votos) out.votos = { ...out.votos, completadoEm: new Date().toISOString() };
  if (erro) (out as FichaIA & { erroComplemento?: string }).erroComplemento = erro.slice(0, 200);
  return out;
}

export async function completarFicha(f: FichaIA, opcoes: { forte?: boolean; soReal?: boolean } = {}): Promise<FichaIA> {
  if (f.fonteFicha === "acervo") return completarDoAcervo(f);
  const repetidos = await votosDuplicadosNoAcervo(f.nome, f.casa, f.votos);
  const semVotos = !temVotos(f.votos?.fixacao) || !temVotos(f.votos?.projecao) || votosSuspeitos(f.votos, f.nome, f.casa) || repetidos;
  if (!geminiConfigurado() || !semVotos) return { ...f, completar: false }; // só falta algo se faltaram os votos
  const alvo = `"${f.nome}"${f.casa ? ` da casa "${f.casa}"` : ""}`;
  type Extra = { fixacao?: number[] | null; projecao?: number[] | null; total?: number | null; origem?: "fragrantica" | "estimativa" | null };
  const SCHEMA_EXTRA = { type: "OBJECT", properties: { fixacao: { type: "ARRAY", items: N }, projecao: { type: "ARRAY", items: N }, total: { type: "INTEGER" }, origem: { type: "STRING", enum: ["fragrantica", "estimativa"] } }, required: [] };
  const [x, viz] = await Promise.all([
    semVotos
      ? geminiJSON<Extra>([{ text: `Abra a página do perfume ${alvo} no Fragrantica${f.fragrantica ? ` (${f.fragrantica})` : ""} e copie:
- "fixacao": as 5 contagens de votos de "Longevidade"/"Longevity" na ordem [muito fraco, fraco, moderado, longo, eterno];
- "projecao": as 4 contagens de "Rastro"/"Sillage" na ordem [íntimo, moderado, forte, enorme];
- "total": o número de votos da avaliação.
Formato obrigatório: "fixacao" deve ter exatamente 5 inteiros copiados da fonte e "projecao" exatamente 4 inteiros; "total" é o total real encontrado. Nunca copie números desta instrução.
Se o Fragrantica não mostrar os números, use o Parfumo, resenhas e lojas, transforme em porcentagens coerentes que somam 100 e use "origem": "estimativa". Nunca devolva zerado e nunca reutilize um vetor fixo de exemplo.` }], { schema: SCHEMA_EXTRA, pesquisar: true, leve: !opcoes.forte, tempo: 80000, maxBuscas: 3, tarefa: opcoes.forte ? "votos_forte" : "votos" }).catch(() => ({}) as Extra)
      : Promise.resolve({} as Extra),
    Promise.resolve([] as NonNullable<FichaIA["mesmaCasa"]>), // "da mesma casa" saiu da ficha
  ]);
  const out: FichaIA = { ...f, completar: false };
  if (semVotos) {
    const soma = (l?: number[] | null) => (l ?? []).reduce((t, n) => t + (Number(n) || 0), 0);
    const pareceEstimativa = x.origem !== "fragrantica" || soma(x.fixacao) === 100 || soma(x.projecao) === 100;
    const respostaSuspeita = votosSuspeitos({ fixacao: x.fixacao, projecao: x.projecao }, f.nome, f.casa) || (opcoes.soReal && pareceEstimativa);
    const novos = respostaSuspeita ? null : votosDe({ ...(f.votos ?? {}), fixacao: x.fixacao ?? undefined, projecao: x.projecao ?? undefined, total: x.total || f.votos?.total, origem: x.origem ?? "estimativa" } as Partial<Votos>, f.votos?.ocasioes?.length ? f.votos.ocasioes : OCASIOES);
    const novosDuplicados = novos ? await votosDuplicadosNoAcervo(f.nome, f.casa, novos) : false;
    if (novos && temVotos(novos.fixacao) && temVotos(novos.projecao) && !novosDuplicados) {
      out.votos = { ...novos, projecao: temVotos(novos.projecao) ? novos.projecao : (f.votos?.projecao ?? novos.projecao), estacoes: f.votos?.estacoes ?? novos.estacoes, dia: f.votos?.dia ?? novos.dia, noite: f.votos?.noite ?? novos.noite };
      out.fixacaoH = horasDosVotos(out.votos.fixacao);
      if (temVotos(out.votos.projecao)) out.projecaoM = metrosDosVotos(out.votos.projecao);
      out.revisar = (f.revisar ?? []).filter((r) => r !== "votos");
    }
  }
  if (viz.length) out.mesmaCasa = viz;
  return out;
}

/** Outros perfumes da mesma marca (seção "Designer" do Fragrantica), com foto. Pesquisa leve. */
export async function buscarMesmaCasa(nome: string, casa: string, link?: string): Promise<NonNullable<FichaIA["mesmaCasa"]>> {
  const SCHEMA_M = { type: "OBJECT", properties: { mesmaCasa: SCHEMA_FICHA.properties.mesmaCasa }, required: ["mesmaCasa"] };
  const r = await geminiJSON<{ mesmaCasa: FichaIA["mesmaCasa"] }>([{ text: `Abra a página do perfume "${nome}"${casa ? ` da casa "${casa}"` : ""} no Fragrantica${link ? ` (${link})` : ""} e devolva "mesmaCasa": até 8 outros perfumes da mesma marca, da seção "Designer ${casa || "da marca"}" da página, cada um com o nome (sem a marca) e "link", o endereço da página dele no Fragrantica copiado exatamente como apareceu na busca (o número no fim identifica a foto). Se não viu a página, deixe "link" vazio; nunca monte um endereço.` }], { schema: SCHEMA_M, pesquisar: true, tempo: 80000 });
  return (r.mesmaCasa ?? []).filter((x, i, l) => x?.nome && normal(x.nome) !== normal(nome) && l.findIndex((y) => normal(y.nome) === normal(x.nome)) === i).slice(0, 8)
    .map((x) => ({ nome: x.nome, link: x.link && /fragrantica\./i.test(x.link) ? x.link : null }))
    .map(async (x) => ({ ...x, imagem: await fotoConferida(x.link, x.nome) }))
    .reduce(async (acc, x) => [...(await acc), await x], Promise.resolve([] as NonNullable<FichaIA["mesmaCasa"]>));
}

/** Refaz a busca de parecidos (e da mesma casa) de um perfume já salvo (botão na ficha). */
export async function buscarParecidos(nome: string, casa: string): Promise<NonNullable<FichaIA["parecidos"]>> {
  const SCHEMA_P = { type: "OBJECT", properties: { parecidos: SCHEMA_FICHA.properties.parecidos }, required: ["parecidos"] };
  const r = await geminiJSON<{ parecidos: FichaIA["parecidos"] }>([{ text: `Pesquise perfumes semelhantes a "${nome}"${casa ? ` da casa "${casa}"` : ""} e devolva "parecidos": a lista completa, cada um com nome, casa, tipo, pct, fonte, trecho e link, seguindo as regras abaixo.
${REGRA_PARECIDOS}` }], { schema: SCHEMA_P, pesquisar: true, tempo: 80000 });
  // sem conferência automática: a pessoa tira os errados na própria ficha
  return (r.parecidos ?? []).filter((x, i, l) => x?.nome && x?.casa && normal(x.nome) !== normal(nome) && l.findIndex((y) => normal(y.nome) === normal(x.nome)) === i).slice(0, 15)
    .map((x) => ({ ...x, pct: Math.max(60, Math.min(99, Math.round(Number(x.pct) || 70))), imagem: linkBate(x.link, x.nome) ? fotoDoFragrantica(x.link) : null }));
}

/** Semelhante colado pela pessoa: nome, casa e foto lidos do próprio link do Fragrantica. */
export function parecidoDoLink(url: string): NonNullable<FichaIA["parecidos"]>[number] | null {
  const c = doLink(url);
  if (!c || !/fragrantica\./i.test(url)) return null;
  return { nome: c.nome, casa: c.casa, tipo: "parecido", pct: 85, fonte: url, trecho: "adicionado por você", link: url, imagem: fotoDoFragrantica(url) };
}

const EM_INGLES = /\b(the|and|with|of|notes?|wood|leaf|leaves|flower|blossom|accord|fresh|sweet|warm|spicy|musk|seed|peel|absolute)\b/i;

/**
 * Última passada: o que ainda veio em inglês (nota, acorde, família ou descrição) é traduzido
 * pelo modelo mais barato, sem pesquisa (custa frações de centavo e só roda se sobrar algo).
 */
async function traduzirSobras(f: FichaIA): Promise<FichaIA> {
  const todas = [...f.notas.saida, ...f.notas.coracao, ...f.notas.fundo];
  const notas = [...new Set(todas.filter((n) => !notaConhecida(n) && /[a-z]/i.test(n)))];
  const acordes = [...new Set(f.acordes.map((a) => a.nome).filter((a) => !acordeConhecido(a)))];
  const familia = null as string | null; // a família já vem como uma das 8
  const descricao = f.descricao && EM_INGLES.test(f.descricao) ? f.descricao : null;
  if (!notas.length && !acordes.length && !familia && !descricao) return f;
  try {
    const SCHEMA_T = { type: "OBJECT", properties: { itens: { type: "ARRAY", items: { type: "OBJECT", properties: { de: { type: "STRING" }, para: { type: "STRING" } }, required: ["de", "para"] } }, descricao: { type: "STRING" } }, required: ["itens"] };
    const r = await geminiJSON<{ itens: { de: string; para: string }[]; descricao?: string | null }>([{ text: `Traduza para o português do Brasil, com os nomes usados no Fragrantica Brasil (ex.: "Pink Pepper" → "Pimenta-rosa", "Fresh Spicy" → "Fresco especiado", "Aromatic Aquatic" → "Aromático Aquático"). Se já estiver em português, repita igual. Nomes próprios de moléculas (Ambroxan, Iso E Super) ficam como estão.
Itens: ${JSON.stringify([...notas, ...acordes, ...(familia ? [familia] : [])])}${descricao ? `\nE traduza também esta descrição em "descricao": ${JSON.stringify(descricao)}` : ""}` }], { schema: SCHEMA_T, leve: true, tempo: 30000, tarefa: "traducao" });
    const mapa = new Map((r.itens ?? []).filter((x) => x?.de && x?.para).map((x) => [x.de.toLowerCase(), x.para.charAt(0).toUpperCase() + x.para.slice(1)]));
    const tr = (n: string) => mapa.get(n.toLowerCase()) ?? n;
    const unicas = (l: string[]) => [...new Set(l.map(tr))];
    return {
      ...f,
      notas: { saida: unicas(f.notas.saida), coracao: unicas(f.notas.coracao), fundo: unicas(f.notas.fundo) },
      acordes: f.acordes.map((a) => ({ ...a, nome: tr(a.nome) })),
      familia: familia ? tr(familia) : f.familia,
      descricao: descricao && r.descricao ? r.descricao : f.descricao,
    };
  } catch (e) {
    console.error("traduzirSobras", e);
    return f;
  }
}

/** ChatGPT: uma única chamada com pesquisa na internet monta a ficha inteira (como no chat). */
async function fichaChatGPT(c: { nome: string; casa: string; concentracao?: string; link?: string }, alvo: string, local?: Perfume): Promise<FichaIA | null> {
  const pagina = c.link ? await lerPagina(c.link) : null;
  // se a página abriu com pirâmide e votos, não precisa pesquisar (a pesquisa é a parte cara)
  const paginaCompleta = Boolean(pagina && /notas de topo|top notes/i.test(pagina.texto) && /longevidade|longevity/i.test(pagina.texto) && /me lembra|reminds me/i.test(pagina.texto));
  // a seção "Este perfume me lembra" costuma ficar no fim da página: junta ao recorte
  const iLembra = pagina ? pagina.texto.search(/me lembra|reminds me/i) : -1;
  const textoPagina = pagina ? pagina.texto.slice(0, paginaCompleta ? 18000 : 12000) + (iLembra > 12000 ? `\n...\n${pagina.texto.slice(iLembra, iLembra + 2500)}` : "") : "";
  try {
    const f = await geminiJSON<FichaIA & { fragrantica?: string }>([{ text: `Pesquise na internet o perfume ${alvo}${c.link ? ` (página: ${c.link})` : ""}. Use as fontes nesta ordem e passe para a seguinte sempre que a anterior não mostrar o dado:
1) Fragrantica (fragrantica.com.br e fragrantica.com);
2) Parfumo (parfumo.com), que mostra nota de fixação e de rastro com número de votos;
3) site da marca e lojas (concentração, ano, frasco);
4) resenhas, fóruns e vídeos (desempenho e perfumes parecidos).
${pagina ? `Texto da página já baixada:\n${textoPagina}\n` : ""}
Pirâmide, acordes e família vêm do Fragrantica, sem misturar. Os outros campos podem vir das outras fontes:
- Pirâmide: EXATAMENTE as notas de topo, coração e base do Fragrantica, com os nomes em português como aparecem no Fragrantica Brasil (ex.: "Cidra", "Groselha Preta", "Cenoura"). Uma nota por item, sem parênteses, sem notas citadas em resenhas ou lojas.
- "acordes": os "Principais acordes" do Fragrantica, na mesma ordem e com os mesmos nomes em português (ex.: "cítrico", "verde", "aromático", "fresco especiado", "frutado", "âmbar"). "valor" é o tamanho da barra, de 0 a 100 (a primeira é 100).
- "familia": UMA só, dentre estas 8: Floral, Cítrica, Amadeirada, Oriental, Aromática, Frutal, Gourmand, Chipre (a família principal do perfume; ex.: Fragrantica "Aromático Aquático" → "Aromática", "Almíscar Floral Amadeirado" → "Floral").
- "votos": as CONTAGENS de votos do Fragrantica (números inteiros, não porcentagens):
  · fixacao = 5 números [Muito fraco, Fraco, Moderada, Longa, Eterno] da seção "Longevidade";
  · projecao = 4 números [Íntimo, Moderada, Forte, Enorme] da seção "Rastro";
  · estacoes (inverno, primavera, verao, outono), dia e noite = votos da seção "Quando usar";
  · total = número de votos da avaliação; origem = "fragrantica".
  · Cada número precisa vir da pesquisa atual. Nunca copie números exemplificativos ou vetores fixos da instrução.
  · Se o Fragrantica não mostrar esses números, NÃO deixe zerado: use a fixação e o rastro do Parfumo, as resenhas e as lojas e transforme em porcentagens coerentes que somam 100, concentrando a maior parcela na categoria indicada pelas fontes; estações e dia/noite ficam de 0 a 100. Use origem = "estimativa".
- "concentracao": a que está escrita no frasco e no site da marca ou das lojas (ex.: "Eau de Parfum", "Eau de Toilette", "Extrait de Parfum"). O Fragrantica muitas vezes não mostra; nesse caso procure na marca e nas lojas. Nunca escreva "Colônia" sem o frasco dizer "Eau de Cologne".
- "pais": o país de origem da marca (ex.: Rayhaan, Lattafa, Armaf → "Emirados Árabes Unidos"; Dior, Chanel → "França"). Pesquise se não souber.
- Ano, gênero e "descricao": UMA frase curta (até 15 palavras) sobre o cheiro, em português.
- "fragrantica": endereço completo da página do perfume no Fragrantica.
- O que não encontrar fica vazio e entra em "revisar".` }], { schema: SCHEMA_PRINCIPAL, pesquisar: !paginaCompleta, maxBuscas: 4, tarefa: "ficha" });
    const imagem = pagina?.imagem ?? fotoDoFragrantica(c.link) ?? fotoDoFragrantica(f.fragrantica);
    f.parecidos = await verificarParecidos(f.nome || c.nome, f.parecidos);
    const { fragrantica: _fr, ...resto } = f;
    void _fr;
    const pronta = finalizar({ ...resto, perfumistas: f.perfumistas ?? [], revisar: f.revisar ?? [], fontes: f.fontes ?? [], forma: f.forma ?? "ret", tampa: /^#[0-9a-f]{6}$/i.test(f.tampa ?? "") ? f.tampa : "#141B18", imagem });
    const duplicados = await votosDuplicadosNoAcervo(pronta.nome || c.nome, pronta.casa || c.casa, pronta.votos);
    const saneada = duplicados ? invalidarVotos(pronta) : pronta;
    // votos faltando ou suspeitos: a tela pede o complemento em segundo plano (outra chamada, sem travar o cadastro)
    const link = c.link ?? (f.fragrantica && /fragrantica\./i.test(f.fragrantica) ? f.fragrantica : undefined);
    const traduzida = await traduzirSobras(saneada);
    return { ...traduzida, acorde: traduzida.acordes[0] ? acordePrincipal(acordePT(traduzida.acordes[0].nome)) : traduzida.acorde, completar: !temVotos(saneada.votos?.fixacao) || !temVotos(saneada.votos?.projecao), fragrantica: link };
  } catch (e) {
    ultimoErroFicha = `ficha: ${e instanceof Error ? e.message.slice(0, 200) : e}`;
    console.error("fichaChatGPT", e);
    if (local) { const { id: _i, clima: _c, ...resto } = local; void _i; void _c; return { ...resto, revisar: [] }; }
    return null;
  }
}
