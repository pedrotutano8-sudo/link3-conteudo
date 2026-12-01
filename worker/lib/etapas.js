// Ciclo de um pedido. Cada etapa avança o status no banco (o painel acompanha ao vivo).
// Etapa 0 (Base): baixa o bruto do Drive, aplica o logo da marca e devolve na pasta de finalizados.
// Módulo 1 (planejarM1): transcrição, corte de pausas, legenda dinâmica, gancho e copy.
import fs from 'node:fs';
import path from 'node:path';
import { medir, montarComLogo, montarEdicao, rodar, juntarBrutos, acertarVolume, misturarTrilha } from './midia.js';
import { escolherTrilha } from './acabamento.js';
import { gerarAss } from './legenda.js';
import { designDoKit, planejarDesign, montarHtml, montarHtmlAtras, renderizarCamada, mascaraCartao, CARTAO, MARCAS_DIR } from './design.js';
import { instantesDeCorte } from './midia.js';
import { opcoesVisuais } from './visual.js';
import { mascaraPessoa, recorteDisponivel } from './recorte.js';
import { fichaDoKit } from './estilos.js';
import { claudeJson } from './ia.js';
import { config } from './config.js';

const extensao = (nome, mime) => path.extname(nome || '') || ({ 'video/quicktime': '.mov', 'video/mp4': '.mp4' }[mime] || '.mp4');
const limpo = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\w.-]+/g, ' ').trim();

// planejador da Base: sem IA, só registra o que vai ser feito
export async function planejarBase({ info, kit }) {
  return { roteiro: { versao: 'base', duracao_final: info.duracao, logo: Boolean(kit?.logo_id), formato: '1080x1920' }, custo: {} };
}

export function criarEtapas({ db, drive, workDir, planejar = planejarBase, lote = null, acabamento = null, pecas = null, log = console.log }) {
  const pasta = (job) => { const d = path.join(workDir, job.id); fs.mkdirSync(d, { recursive: true }); return d; };
  const estadoArq = (job) => path.join(pasta(job), 'estado.json');
  const ler = (job) => { try { return JSON.parse(fs.readFileSync(estadoArq(job), 'utf8')); } catch { return {}; } };
  const gravar = (job, e) => fs.writeFileSync(estadoArq(job), JSON.stringify({ ...ler(job), ...e }));

  async function garantirBruto(job) {
    const e = ler(job);
    // a chave muda quando um take é incluído no pedido: aí o bruto é baixado e juntado de novo
    const chave = Array.isArray(job.origens) && job.origens.length > 1 ? job.origens.map((o) => o.id).join(',') : job.origem_drive_id;
    // estado antigo (sem chave): o bruto foi feito só com os takes originais, sem os incluídos depois
    const originais = (job.origens || []).filter((o) => !o.incluido);
    const antiga = e.chave || (originais.length > 1 ? originais.map((o) => o.id).join(',') : (originais[0]?.id || job.origem_drive_id));
    if (e.bruto && fs.existsSync(e.bruto) && antiga === chave) return e;
    if (e.bruto) fs.rmSync(e.bruto, { force: true });
    // reel com vários takes (veio de um lote): baixa todos e junta na ordem
    if (Array.isArray(job.origens) && job.origens.length > 1) {
      await db.atualizar(job.id, 'baixando');
      const locais = [];
      for (const [k, o] of job.origens.entries()) {
        const meta = await drive.meta(o.id);
        const dest = path.join(pasta(job), `take-${String(k).padStart(2, '0')}${extensao(meta.name, meta.mimeType)}`);
        await drive.baixar(o.id, dest);
        locais.push(dest);
      }
      const bruto = path.join(pasta(job), 'bruto.mp4');
      await juntarBrutos(locais, bruto);
      locais.forEach((l) => fs.rmSync(l, { force: true }));
      await db.atualizar(job.id, 'preparando', {}, `Baixados e juntados ${locais.length} takes`);
      const info = await medir(bruto);
      gravar(job, { bruto, nome: job.origem_nome || 'roteiro', info, chave });
      return ler(job);
    }
    if (!job.origem_drive_id) throw new Error('Pedido sem arquivo do Drive');
    await db.atualizar(job.id, 'baixando');
    const meta = await drive.meta(job.origem_drive_id);
    if (meta.mimeType === 'application/vnd.google-apps.folder') throw new Error('O link é de uma pasta: para reel, cole o link do vídeo');
    const bruto = path.join(pasta(job), 'bruto' + extensao(meta.name, meta.mimeType));
    await drive.baixar(job.origem_drive_id, bruto);
    await db.atualizar(job.id, 'preparando', {}, `Baixado: ${meta.name}`);
    const info = await medir(bruto);
    if (!info.largura) throw new Error('O arquivo não tem vídeo');
    gravar(job, { bruto, nome: meta.name, info, chave });
    return ler(job);
  }

  async function logoLocal(job, kit) {
    if (!kit?.logo_id) return null;
    const a = await db.asset(kit.logo_id);
    if (/svg/i.test(a.mime || a.nome)) { log(`job ${job.id}: logo em SVG ainda não suportado na Base, usando sem logo`); return null; }
    const destino = path.join(pasta(job), 'logo' + (path.extname(a.nome) || '.png'));
    if (!fs.existsSync(destino)) await db.baixarAsset(a.storage_path, destino);
    return destino;
  }

  // fonte da marca: asset enviado (ttf/otf) → pasta do pedido; nome da família lido com fc-scan
  async function fonteLocal(job, kit) {
    const ref = kit?.fontes?.corpo || kit?.fontes?.titulo;
    if (!ref) return {};
    if (!/^[0-9a-f-]{36}$/i.test(ref)) return { familia: ref };
    try {
      const a = await db.asset(ref);
      const dir = path.join(pasta(job), 'fontes'); fs.mkdirSync(dir, { recursive: true });
      const arq = path.join(dir, path.basename(a.nome || 'fonte.ttf'));
      if (!fs.existsSync(arq)) await db.baixarAsset(a.storage_path, arq);
      const familia = (await rodar('fc-scan', ['--format', '%{family[0]}', arq])).trim();
      return familia ? { fontsDir: dir, familia } : {};
    } catch (err) { log(`job ${job.id}: fonte da marca não carregou (${err.message}), usando a padrão`); return {}; }
  }

  async function renderizar(job, e, roteiro, kit, saida, { previa = false } = {}) {
    const logo = await logoLocal(job, kit);
    if (roteiro?.versao !== 'm1') return montarComLogo(e.bruto, saida, { logo, previa });
    const cfg = designDoKit(kit);
    if (cfg) return renderizarComDesign(job, e, roteiro, kit, cfg, saida, { previa, logo });
    const f = await fonteLocal(job, kit);
    const ass = path.join(pasta(job), 'legenda.ass');
    fs.writeFileSync(ass, gerarAss({ palavras: roteiro.palavras, duracao: roteiro.duracao_final, kit: kit || {}, titulo: roteiro.titulo, ...(f.familia ? { fonte: f.familia } : {}) }));
    const broll = acabamento ? await acabamento.arquivosBroll(kit, roteiro.broll, { previa }).catch((err) => { log(`job ${job.id}: B-roll não carregou (${err.message})`); return []; }) : [];
    await montarEdicao(e.bruto, saida, { trechos: roteiro.trechos, ass, fontsDir: f.fontsDir, logo, previa, temAudio: e.info.temAudio, broll });
    const ficha = fichaDoKit(kit);
    roteiro.ficha = { estilo: ficha.estilo, nome: ficha.nome, versao: ficha.versao };
    const trilha = e.info.temAudio && ficha.elementos.trilha ? escolherTrilha(kit) : null;
    if (trilha) await misturarTrilha(saida, trilha).catch((err) => log(`job ${job.id}: trilha não entrou (${err.message})`));
    if (e.info.temAudio) await acertarVolume(saida).catch(() => null);
    return saida;
  }

  // camada de design da marca (legenda, gancho, capítulos, cartões de B-roll, encerramento) feita no Chromium
  async function renderizarComDesign(job, e, roteiro, kit, cfg, saida, { previa, logo }) {
    // ritmo e palavras atrás: ficha da marca (padrão) + o que foi pedido no reel (RITMO / PALAVRAS-CHAVE no ajuste)
    const op = opcoesVisuais(cfg.el, roteiro.visual || {});
    if (op.atras && !recorteDisponivel()) { log(`job ${job.id}: modelo de recorte não instalado, sem palavras atrás`); op.atras = null; }
    if (!roteiro.design) {
      // dois quadros do vídeo (enquadramento igual ao da edição) para a IA ver onde fica o rosto
      const quadros = [];
      for (const [k, [a, b]] of [roteiro.trechos[0], roteiro.trechos[Math.floor(roteiro.trechos.length / 2)]].filter(Boolean).entries()) {
        const jpg = path.join(pasta(job), `quadro-${k}.jpg`);
        const t = b == null ? a + 0.5 : a + Math.min(0.5, (b - a) / 2);
        await rodar(config.ffmpeg, ['-y', '-ss', t.toFixed(2), '-i', e.bruto, '-frames:v', '1', '-vf', 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,scale=360:640', '-q:v', '4', jpg]).catch(() => null);
        if (fs.existsSync(jpg)) quadros.push(fs.readFileSync(jpg).toString('base64'));
      }
      const d = await planejarDesign({ palavras: roteiro.palavras, duracao: roteiro.duracao_final, titulo: roteiro.titulo, broll: (roteiro.broll || []).map((b) => (b.inicio < 3 ? { ...b, inicio: 3 } : b)), marca: cfg.marca || '', quadros, ficha: cfg.ficha, opcoes: op }, { claudeJson });
      roteiro.design = d.plano;
      log(`job ${job.id}: design planejado (US$ ${d.usd.toFixed(4)})`);
    }
    // cartão de B-roll nunca nos 3 primeiros segundos (é do gancho): empurra o início ou descarta se ficar curto
    const brollPlano = (roteiro.broll || []).map((b) => (b.inicio < 3 ? { ...b, inicio: 3 } : b)).filter((b) => b.fim - b.inicio >= 1.2);
    const broll = acabamento ? await acabamento.arquivosBroll(kit, brollPlano, { previa: false }).catch((err) => { log(`job ${job.id}: B-roll não carregou (${err.message})`); return []; }) : [];
    // imagem gerada por IA entra em tela cheia: no cartão ela parece colada (pedido da Link 3, 01/12)
    if (broll.some((b) => b.ia)) cfg = { ...cfg, el: { ...cfg.el, cartoes: false } };
    const logoMarca = cfg.logo && fs.existsSync(path.join(MARCAS_DIR, cfg.logo)) ? path.join(MARCAS_DIR, cfg.logo) : logo;
    // ritmo dinâmico: cartão de B-roll entra mais rápido e de mais longe
    const cartao = op.ritmo ? { ...CARTAO, entra: 0.26, sobe: 120, sai: 0.18 } : CARTAO;
    const { html, total, pb, cauda } = montarHtml({ plano: roteiro.design, palavras: roteiro.palavras, duracao: roteiro.duracao_final, cfg, logo: logoMarca, broll, ritmo: op.ritmo, cortes: instantesDeCorte(roteiro.trechos), cartao });
    roteiro.ficha = { estilo: cfg.ficha.estilo, nome: cfg.ficha.nome, versao: cfg.ficha.versao, ritmo: op.ritmo, atras: (op.atras && roteiro.design.atras?.map((a) => a.texto)) || [] };
    const camada = path.join(pasta(job), 'camada.mov');
    const temporarios = [camada];
    try {
      await renderizarCamada(html, { total, saida: camada, log: (m) => log(`job ${job.id}: ${m}`) });
      const mascara = mascaraCartao(path.join(pasta(job), 'cartao.pgm'));
      let atras = null;
      if (op.atras && roteiro.design.atras?.length) {
        const janelas = roteiro.design.atras.map((a) => [a.t, a.fim]);
        const camadaAtras = path.join(pasta(job), 'camada-atras.mov'), mascaraP = path.join(pasta(job), 'pessoa.mkv');
        temporarios.push(camadaAtras, mascaraP);
        await renderizarCamada(montarHtmlAtras({ plano: roteiro.design, cfg, total }).html, { total, saida: camadaAtras, log: (m) => log(`job ${job.id}: (atrás) ${m}`) });
        await mascaraPessoa(e.bruto, { trechos: roteiro.trechos, janelas, saida: mascaraP, ritmo: op.ritmo, log: (m) => log(`job ${job.id}: ${m}`) });
        atras = { camada: camadaAtras, mascara: mascaraP, janelas };
      }
      await montarEdicao(e.bruto, saida, { trechos: roteiro.trechos, logo, previa, temAudio: e.info.temAudio, broll, design: { camada, cauda, pb, grade: cfg.el.grade, ritmo: op.ritmo, atras, cartao: cfg.el.cartoes ? { ...cartao, mascara } : null } });
    } finally { temporarios.forEach((t) => fs.rmSync(t, { force: true })); }
    const trilha = e.info.temAudio && cfg.el.trilha ? escolherTrilha(kit) : null;
    if (trilha) await misturarTrilha(saida, trilha).catch((err) => log(`job ${job.id}: trilha não entrou (${err.message})`));
    if (e.info.temAudio) await acertarVolume(saida).catch(() => null);
    return saida;
  }

  async function planejarERenderizar(job, { ajuste } = {}) {
    const e = await garantirBruto(job);
    const kit = await db.kit(job.client_id);
    if (job.status !== 'planejando') await db.atualizar(job.id, 'planejando');
    const cliente = await db.cliente(job.client_id);
    const r = await planejar({ job, cliente, kit, info: e.info, ajuste, respostas: await db.respostas(job.id), roteiroAnterior: job.roteiro, bruto: e.bruto, pasta: pasta(job) });
    if (r.pergunta) { await db.perguntar(job.id, r.pergunta, r.opcoes); return 'aguardando_resposta'; }
    await db.atualizar(job.id, 'renderizando', { roteiro: r.roteiro, kit_versao: kit?.versao ?? null, ...r.custo });
    const previa = path.join(pasta(job), `previa-${Date.now()}.mp4`);
    await renderizar(job, e, r.roteiro, kit, previa, { previa: true });
    const destino = await db.enviarPrevia(`${job.org_id}/${job.id}/${path.basename(previa)}`, previa);
    fs.rmSync(previa, { force: true });
    await db.atualizar(job.id, 'previa_pronta', { previa_path: destino, roteiro: r.roteiro });
    return 'previa_pronta';
  }

  // refaz só a prévia com o roteiro que já existe (sem chamar a IA de novo): para ajuste de áudio, trilha ou visual
  async function refazerPrevia(job) {
    if (!job.roteiro) throw new Error('pedido sem roteiro: precisa planejar primeiro');
    const e = await garantirBruto(job);
    const kit = await db.kit(job.client_id);
    const previa = path.join(pasta(job), `previa-${Date.now()}.mp4`);
    await renderizar(job, e, job.roteiro, kit, previa, { previa: true });
    const destino = await db.enviarPrevia(`${job.org_id}/${job.id}/${path.basename(previa)}`, previa);
    fs.rmSync(previa, { force: true });
    await db.atualizar(job.id, 'previa_pronta', { previa_path: destino, roteiro: job.roteiro });
    return 'previa_pronta';
  }

  async function entregar(job) {
    const e = await garantirBruto(job);
    await db.atualizar(job.id, 'entregando');
    const [cliente, kit] = await Promise.all([db.cliente(job.client_id), db.kit(job.client_id)]);
    // sem pasta de finalizados cadastrada: cria "Finalizados (sistema)" dentro da pasta do cliente
    let destinoPasta = cliente.pasta_finalizados_id;
    if (!destinoPasta) {
      if (!cliente.pasta_brutos_id) throw new Error('Cliente sem pasta no Drive cadastrada');
      destinoPasta = await drive.pastaFilha(cliente.pasta_brutos_id, 'Finalizados (sistema)');
    }
    const final = path.join(pasta(job), 'final.mp4');
    await renderizar(job, e, job.roteiro, kit, final);
    const nome = `${limpo(cliente.nome)} - ${job.numero} - ${limpo(path.parse(e.nome || job.origem_nome || 'reel').name)}.mp4`;
    const arq = await drive.enviar(final, { nome, pastaId: destinoPasta });
    await db.atualizar(job.id, 'entregue', { final_drive_id: arq.id }, `No Drive: ${nome}`);
    fs.rmSync(pasta(job), { recursive: true, force: true });
    return 'entregue';
  }

  async function processar(job) {
    if (job.tipo === 'lote') {
      if (!lote) throw new Error('Pedido em lote precisa do Módulo 1 ligado (chaves de IA no servidor)');
      return lote(job);
    }
    if (job.tipo === 'carrossel' || job.tipo === 'post') {
      if (!pecas) throw new Error('Carrossel e post precisam da chave da IA no servidor (Módulo 2)');
      return pecas.processar(job);
    }
    if (job.tipo !== 'reel') throw new Error(`tipo de pedido desconhecido: ${job.tipo}`);
    switch (job.status) {
      case 'na_fila': case 'planejando': return planejarERenderizar(job);
      case 'ajuste_pedido': return planejarERenderizar(job, { ajuste: await db.ultimoAjuste(job.id) });
      case 'aprovado': return entregar(job);
      default: throw new Error(`status inesperado na fila: ${job.status}`);
    }
  }
  // renderiza a prévia de um roteiro num arquivo, sem mexer no pedido (testes de visual: scripts/teste-visual.mjs)
  async function renderizarArquivo(job, roteiro, saida) {
    const e = await garantirBruto(job);
    const kit = await db.kit(job.client_id);
    await renderizar(job, e, roteiro, kit, saida, { previa: true });
    return { saida, roteiro };
  }
  return { processar, refazerPrevia, renderizarArquivo };
}
