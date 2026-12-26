// Adedonha da Família — servidor central (Etapa 3: conferência e pontos)
// Node puro, sem dependências. Guarda as salas em memória.
// Serve também os arquivos do cliente (PWA) na mesma porta.
//
// Fases da sala: 'espera' -> 'rodada' -> 'encerrando' -> 'conferencia'
//   -> 'resultado' -> 'espera'... (ou 'fim-partida' na última rodada)
// O servidor é a fonte da verdade: sorteia letra/categorias, controla o
// cronômetro, apura os votos de anulação e calcula os pontos 10/5/0.
// A sala pode ter PARTIDA com número definido de rodadas (3, 5, 10...) ou
// ser livre (placar acumulado sem fim). Placar e histórico vivem na sala.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORTA = process.env.PORT || 3000;
const PASTA_CLIENTE = path.join(__dirname, '..', 'cliente');
const MAX_JOGADORES = 8;
const SEGUNDOS_ENCERRAMENTO = 5; // fôlego depois do STOP para terminar de digitar

// Banco de categorias estilo Stop/Adedonha (48).
const CATEGORIAS = [
  'Nome', 'Nome de menina', 'Nome de menino', 'Cidade', 'Estado', 'País',
  'Animal', 'Animal do mar', 'Pássaro', 'Inseto', 'Fruta', 'Verdura ou legume',
  'Cor', 'Profissão', 'Objeto', 'Marca', 'Filme', 'Música', 'Cantor ou banda',
  'Comida', 'Bebida', 'Doce', 'Esporte', 'Time de futebol', 'Parte do corpo',
  'Roupa', 'Meio de transporte', 'Lugar da casa', 'Coisa da cozinha',
  'Brinquedo', 'Instrumento musical', 'Flor', 'Árvore', 'Personagem',
  'Super-herói', 'Desenho animado', 'Livro', 'Jogo', 'Aplicativo',
  'Coisa da praia', 'Coisa do sítio', 'Ferramenta', 'Móvel', 'Eletrodoméstico',
  'Material escolar', 'Sentimento', 'Coisa que voa', 'Coisa redonda',
];

// Letras do sorteio: fora K, W, X, Y, Z (quase não têm palavras em português
// e só travam a rodada da família). Q fica (queijo, quatro, quintal...).
const LETRAS_SORTEIO = 'ABCDEFGHIJLMNOPQRSTUV';

// rodadasPartida: 0 = partida livre (sem fim); 3, 5, 10 = partida fechada.
const CONFIG_PADRAO = {
  qtdCategorias: 8, tempoSegundos: 90, stopLigado: true, stopMinimo: 'metade',
  rodadasPartida: 0,
};

// salas: codigo -> { codigo, jogadores, fase, config, rodada, numeroRodada,
//   letrasUsadas, placar, historico, rodadasConcluidas, criadaEm }
// placar: chaveDoNome -> { nome, pontos } (pelo nome, para quem sair e voltar
// com o mesmo nome recuperar os pontos). historico: [{ numero, letra, pontos }]
const salas = new Map();

const LETRAS_CODIGO = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sem I, L, O, 0, 1 (confundem)
function gerarCodigo() {
  let codigo;
  do {
    codigo = Array.from({ length: 6 }, () =>
      LETRAS_CODIGO[crypto.randomInt(LETRAS_CODIGO.length)]
    ).join('');
  } while (salas.has(codigo));
  return codigo;
}

function embaralhar(lista) {
  const copia = [...lista];
  for (let i = copia.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [copia[i], copia[j]] = [copia[j], copia[i]];
  }
  return copia;
}

function sortearLetra(sala) {
  // Não repete letra até esgotar o alfabeto do sorteio.
  let disponiveis = [...LETRAS_SORTEIO].filter(l => !sala.letrasUsadas.includes(l));
  if (disponiveis.length === 0) { sala.letrasUsadas = []; disponiveis = [...LETRAS_SORTEIO]; }
  const letra = disponiveis[crypto.randomInt(disponiveis.length)];
  sala.letrasUsadas.push(letra);
  return letra;
}

function sortearCategorias(sala, qtd) {
  // Não repete categoria até esgotar o banco de 48 (como as letras).
  // Ao esgotar, começa um ciclo novo já excluindo as categorias da rodada
  // anterior, para nunca repetir o mesmo conjunto duas rodadas seguidas.
  let disponiveis = CATEGORIAS.filter(c => !sala.categoriasUsadas.includes(c));
  if (disponiveis.length < qtd) {
    sala.categoriasUsadas = [...sala.categoriasAnteriores];
    disponiveis = CATEGORIAS.filter(c => !sala.categoriasUsadas.includes(c));
  }
  const sorteadas = embaralhar(disponiveis).slice(0, qtd);
  sala.categoriasUsadas.push(...sorteadas);
  sala.categoriasAnteriores = sorteadas;
  return sorteadas;
}

function minimoStop(config) {
  return config.stopMinimo === 'todas' ? config.qtdCategorias : Math.ceil(config.qtdCategorias / 2);
}

function contarPreenchidas(respostas) {
  return (respostas || []).filter(r => typeof r === 'string' && r.trim().length > 0).length;
}

function normalizarRespostas(respostas, qtd) {
  if (!Array.isArray(respostas)) return null;
  const limpas = respostas.slice(0, qtd).map(r => (typeof r === 'string' ? r.slice(0, 60) : ''));
  while (limpas.length < qtd) limpas.push('');
  return limpas;
}

// Texto comparável: sem acento, minúsculas, sem espaços nas pontas nem
// espaços repetidos no meio. Serve para letra inicial, repetidas e placar.
function normalizarTexto(texto) {
  return String(texto || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().trim().replace(/\s+/g, ' ');
}

function comecaComALetra(texto, letra) {
  const limpo = normalizarTexto(texto);
  const primeiraLetra = limpo.match(/[a-z]/);
  return !!primeiraLetra && primeiraLetra[0] === letra.toLowerCase();
}

// Estado de uma resposta na conferência:
// 'branco' e 'letra-errada' nascem zeradas, sem votação.
// 'anulada' só com MAIORIA dos jogadores presentes votando (empate vale).
// Voto de quem saiu da sala não conta: a maioria recalcula com os presentes.
function estadoResposta(sala, alvoId, indice) {
  const r = sala.rodada;
  const texto = (r.respostas[alvoId] || [])[indice] || '';
  if (!texto.trim()) return { texto, estado: 'branco', votos: 0, votantes: [] };
  if (!comecaComALetra(texto, r.letra))
    return { texto, estado: 'letra-errada', votos: 0, votantes: [] };
  const presentes = new Set(sala.jogadores.map(j => j.id));
  const votantes = (r.votos[`${alvoId}:${indice}`] || []).filter(id => presentes.has(id));
  const anulada = votantes.length * 2 > sala.jogadores.length;
  return { texto, estado: anulada ? 'anulada' : 'valendo', votos: votantes.length, votantes };
}

// Pontuação clássica: única e válida = 10; repetida entre válidas = 5 para
// cada um que repetiu; anulada, em branco ou letra errada = 0.
// A mesma conta serve de prévia na conferência e de apuração ao fechar.
function pontuarRodada(sala) {
  const r = sala.rodada;
  const porJogador = {};
  for (const id of Object.keys(r.nomes))
    porJogador[id] = { porCategoria: r.categorias.map(() => 0), total: 0 };
  r.categorias.forEach((_, i) => {
    const validas = Object.keys(r.nomes)
      .map(id => ({ id, ...estadoResposta(sala, id, i) }))
      .filter(e => e.estado === 'valendo');
    const contagem = {};
    for (const e of validas) {
      const chave = normalizarTexto(e.texto);
      contagem[chave] = (contagem[chave] || 0) + 1;
    }
    for (const e of validas) {
      const pontos = contagem[normalizarTexto(e.texto)] > 1 ? 5 : 10;
      porJogador[e.id].porCategoria[i] = pontos;
      porJogador[e.id].total += pontos;
    }
  });
  return porJogador;
}

// Detalhe das respostas de todos para a tela (conferência, resultado, fim).
function detalheRespostas(sala, jogadorId, pontosPorJogador) {
  const r = sala.rodada;
  return Object.keys(r.nomes).map(id => ({
    jogadorId: id,
    nome: r.nomes[id],
    totalRodada: pontosPorJogador[id] ? pontosPorJogador[id].total : 0,
    respostas: r.categorias.map((_, i) => {
      const e = estadoResposta(sala, id, i);
      return {
        texto: e.texto,
        estado: e.estado,
        votos: e.votos,
        euVotei: jogadorId ? e.votantes.includes(jogadorId) : false,
        pontos: pontosPorJogador[id] ? pontosPorJogador[id].porCategoria[i] : 0,
      };
    }),
  }));
}

// Avança a fase conforme o relógio do servidor (chamado a cada pedido e no relógio geral).
function atualizarFase(sala) {
  const agora = Date.now();
  if (sala.fase === 'rodada' && sala.rodada && agora >= sala.rodada.terminaEm) {
    sala.fase = 'conferencia';
    sala.rodada.motivoFim = 'tempo';
    sala.rodada.encerradaEm = sala.rodada.terminaEm;
  } else if (sala.fase === 'encerrando' && sala.rodada && agora >= sala.rodada.encerraEm) {
    sala.fase = 'conferencia';
    sala.rodada.motivoFim = 'stop';
    sala.rodada.encerradaEm = sala.rodada.encerraEm;
  }
}

function limparSalasVelhas() {
  const agora = Date.now();
  for (const [codigo, sala] of salas) {
    atualizarFase(sala);
    // remove jogadores sem sinal há mais de 60s (respostas e placar ficam)
    sala.jogadores = sala.jogadores.filter(j => agora - j.ultimoSinal < 60000);
    if (sala.jogadores.length === 0) salas.delete(codigo);
    else if (!sala.jogadores.some(j => j.anfitriao)) sala.jogadores[0].anfitriao = true;
  }
}
setInterval(limparSalasVelhas, 1000);

// Placar ordenado: quem está na sala (mesmo com 0) + quem já pontuou e saiu.
function visaoPlacar(sala) {
  const porNome = new Map();
  for (const entrada of Object.values(sala.placar))
    porNome.set(normalizarTexto(entrada.nome),
      { nome: entrada.nome, pontos: entrada.pontos, presente: false, jogadorId: null });
  for (const j of sala.jogadores) {
    const chave = normalizarTexto(j.nome);
    const entrada = porNome.get(chave) || { nome: j.nome, pontos: 0 };
    entrada.nome = j.nome;
    entrada.presente = true;
    entrada.jogadorId = j.id;
    porNome.set(chave, entrada);
  }
  const lista = [...porNome.values()]
    .sort((a, b) => b.pontos - a.pontos || a.nome.localeCompare(b.nome, 'pt-BR'));
  const maior = lista.length ? lista[0].pontos : 0;
  for (const entrada of lista)
    entrada.lider = sala.historico.length > 0 && entrada.pontos === maior;
  return lista;
}

function visaoPartida(sala) {
  const total = sala.config.rodadasPartida > 0 ? sala.config.rodadasPartida : null;
  const emAndamento = ['rodada', 'encerrando', 'conferencia'].includes(sala.fase);
  return {
    rodadasTotal: total, // null = partida livre
    concluidas: sala.rodadasConcluidas,
    rodadaAtual: sala.rodadasConcluidas + (emAndamento ? 1 : 0),
  };
}

function visaoRodada(sala, jogadorId) {
  const r = sala.rodada;
  if (!r) return null;
  const agora = Date.now();
  const fimEfetivo = sala.fase === 'encerrando' ? r.encerraEm : r.terminaEm;
  const visao = {
    numero: r.numero,
    numeroNaPartida: sala.rodadasConcluidas + 1,
    letra: r.letra,
    categorias: r.categorias,
    terminaEm: r.terminaEm,
    encerraEm: r.encerraEm,
    agoraServidor: agora,
    tempoRestanteMs: Math.max(0, fimEfetivo - agora),
    stopPor: r.stopPor, // {id, nome} ou null
    motivoFim: r.motivoFim,
    minimoStop: minimoStop(sala.config),
    minhasRespostas: jogadorId && r.respostas[jogadorId] ? r.respostas[jogadorId] : null,
  };
  if (sala.fase === 'conferencia') {
    // Prévia ao vivo: pontos como ficariam se a conferência fechasse agora.
    visao.respostasDeTodos = detalheRespostas(sala, jogadorId, pontuarRodada(sala));
    visao.totalVotantes = sala.jogadores.length;
    visao.votosParaAnular = Math.floor(sala.jogadores.length / 2) + 1;
  } else if (sala.fase === 'resultado' || sala.fase === 'fim-partida') {
    // Fotografia da apuração: não muda se alguém sair depois.
    visao.respostasDeTodos = r.detalheFinal;
    visao.totalVotantes = r.totalVotantesFinal;
    visao.votosParaAnular = Math.floor(r.totalVotantesFinal / 2) + 1;
  }
  return visao;
}

function visaoSala(sala, jogadorId) {
  atualizarFase(sala);
  const placar = visaoPlacar(sala);
  return {
    codigo: sala.codigo,
    fase: sala.fase,
    config: sala.config,
    numeroRodada: sala.numeroRodada,
    partida: visaoPartida(sala),
    placar,
    historico: sala.historico,
    // No fim da partida: quem tem mais pontos (pode empatar).
    campeoes: sala.fase === 'fim-partida'
      ? placar.filter(p => p.lider).map(p => p.nome) : null,
    jogadores: sala.jogadores.map(j => ({
      id: j.id,
      nome: j.nome,
      anfitriao: j.anfitriao,
      // Durante a rodada, quantas categorias cada um já preencheu (sem revelar o conteúdo).
      preenchidas: sala.rodada && (sala.fase === 'rodada' || sala.fase === 'encerrando')
        ? contarPreenchidas(sala.rodada.respostas[j.id]) : null,
    })),
    total: sala.jogadores.length,
    maximo: MAX_JOGADORES,
    rodada: visaoRodada(sala, jogadorId),
  };
}

function responderJson(res, status, objeto) {
  const corpo = JSON.stringify(objeto);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(corpo);
}

function lerCorpo(req) {
  return new Promise((resolve, reject) => {
    let dados = '';
    req.on('data', parte => { dados += parte; if (dados.length > 100000) req.destroy(); });
    req.on('end', () => {
      try { resolve(dados ? JSON.parse(dados) : {}); }
      catch { reject(new Error('corpo invalido')); }
    });
    req.on('error', reject);
  });
}

function nomeValido(nome) {
  return typeof nome === 'string' && nome.trim().length >= 1 && nome.trim().length <= 20;
}

// Valida a configuração vinda do anfitrião. A tela oferece 6/8/10/12 categorias,
// 60/90/120 segundos e partida livre/3/5/10 rodadas; o servidor aceita tempos
// de 3 a 180s e partidas de até 20 rodadas (flexibilidade e teste).
function validarConfig(bruta, atual) {
  if (!bruta || typeof bruta !== 'object') return { config: atual };
  const config = { ...atual };
  if (bruta.qtdCategorias !== undefined) {
    if (![6, 8, 10, 12].includes(bruta.qtdCategorias))
      return { erro: 'Escolha 6, 8, 10 ou 12 categorias.' };
    config.qtdCategorias = bruta.qtdCategorias;
  }
  if (bruta.tempoSegundos !== undefined) {
    if (!Number.isInteger(bruta.tempoSegundos) || bruta.tempoSegundos < 3 || bruta.tempoSegundos > 180)
      return { erro: 'O tempo da rodada precisa ser entre 60 e 120 segundos.' };
    config.tempoSegundos = bruta.tempoSegundos;
  }
  if (bruta.stopLigado !== undefined) config.stopLigado = !!bruta.stopLigado;
  if (bruta.stopMinimo !== undefined) {
    if (!['metade', 'todas'].includes(bruta.stopMinimo))
      return { erro: 'A regra do STOP é metade ou todas as categorias.' };
    config.stopMinimo = bruta.stopMinimo;
  }
  if (bruta.rodadasPartida !== undefined) {
    if (!Number.isInteger(bruta.rodadasPartida) || bruta.rodadasPartida < 0 || bruta.rodadasPartida > 20)
      return { erro: 'A partida pode ser livre ou ter de 1 a 20 rodadas.' };
    config.rodadasPartida = bruta.rodadasPartida;
  }
  return { config };
}

function guardarRespostas(sala, jogadorId, respostas) {
  if (!sala.rodada || (sala.fase !== 'rodada' && sala.fase !== 'encerrando')) return false;
  const limpas = normalizarRespostas(respostas, sala.rodada.categorias.length);
  if (!limpas) return false;
  sala.rodada.respostas[jogadorId] = limpas;
  const jogador = sala.jogadores.find(j => j.id === jogadorId);
  if (jogador) sala.rodada.nomes[jogadorId] = jogador.nome;
  return true;
}

function zerarPartida(sala) {
  sala.placar = {};
  sala.historico = [];
  sala.rodadasConcluidas = 0;
}

async function tratarApi(req, res, url) {
  // POST /api/salas  {nome} -> cria sala
  if (req.method === 'POST' && url.pathname === '/api/salas') {
    const { nome } = await lerCorpo(req);
    if (!nomeValido(nome)) return responderJson(res, 400, { erro: 'Escreva seu nome para criar a sala.' });
    const codigo = gerarCodigo();
    const jogador = { id: crypto.randomUUID(), nome: nome.trim(), anfitriao: true, ultimoSinal: Date.now() };
    const sala = {
      codigo, jogadores: [jogador], criadaEm: Date.now(),
      fase: 'espera', config: { ...CONFIG_PADRAO }, rodada: null,
      numeroRodada: 0, letrasUsadas: [], categoriasUsadas: [], categoriasAnteriores: [],
      placar: {}, historico: [], rodadasConcluidas: 0,
    };
    salas.set(codigo, sala);
    return responderJson(res, 201, { voce: { id: jogador.id }, sala: visaoSala(sala, jogador.id) });
  }

  const m = url.pathname.match(/^\/api\/salas\/([A-Za-z0-9]{6})(\/entrar|\/sair|\/sinal|\/config|\/iniciar|\/respostas|\/stop|\/votar|\/fechar-conferencia|\/nova-rodada|\/zerar-placar|\/nova-partida)?$/);
  if (!m) return responderJson(res, 404, { erro: 'Caminho não encontrado.' });
  const codigo = m[1].toUpperCase();
  const acao = m[2] || '';
  const sala = salas.get(codigo);

  // GET /api/salas/CODIGO -> estado público da sala (sem respostas durante a rodada)
  if (req.method === 'GET' && acao === '') {
    if (!sala) return responderJson(res, 404, { erro: 'Não achei nenhuma sala com esse código. Confira as letras e tente de novo.' });
    return responderJson(res, 200, { sala: visaoSala(sala, null) });
  }

  if (req.method !== 'POST') return responderJson(res, 405, { erro: 'Método não permitido.' });
  const corpo = await lerCorpo(req);

  // POST /api/salas/CODIGO/entrar {nome}
  if (acao === '/entrar') {
    const { nome } = corpo;
    if (!nomeValido(nome)) return responderJson(res, 400, { erro: 'Escreva seu nome para entrar na sala.' });
    if (!sala) return responderJson(res, 404, { erro: 'Não achei nenhuma sala com esse código. Confira as letras e tente de novo.' });
    atualizarFase(sala);
    if (sala.jogadores.length >= MAX_JOGADORES) return responderJson(res, 409, { erro: 'Essa sala já está cheia (8 jogadores).' });
    if (sala.jogadores.some(j => j.nome.toLowerCase() === nome.trim().toLowerCase()))
      return responderJson(res, 409, { erro: 'Já tem alguém com esse nome na sala. Use outro nome ou um apelido.' });
    const jogador = { id: crypto.randomUUID(), nome: nome.trim(), anfitriao: false, ultimoSinal: Date.now() };
    sala.jogadores.push(jogador);
    // Quem entra no meio da rodada já entra jogando o tempo que falta.
    // Quem entra na conferência não jogou a rodada (não pontua nela), mas
    // pode votar: está vendo as respostas como todo mundo.
    if (sala.rodada && (sala.fase === 'rodada' || sala.fase === 'encerrando')) {
      sala.rodada.respostas[jogador.id] = sala.rodada.categorias.map(() => '');
      sala.rodada.nomes[jogador.id] = jogador.nome;
    }
    return responderJson(res, 200, { voce: { id: jogador.id }, sala: visaoSala(sala, jogador.id) });
  }

  // Daqui em diante, precisa ser jogador da sala.
  if (!sala) return responderJson(res, 404, { erro: 'A sala não existe mais. Crie uma nova ou entre com outro código.' });
  atualizarFase(sala);
  const jogador = sala.jogadores.find(j => j.id === corpo.jogadorId);
  if (!jogador) return responderJson(res, 404, { erro: 'Você não está mais nessa sala. Entre de novo com o código.' });
  jogador.ultimoSinal = Date.now();

  // POST /sinal {jogadorId, respostas?} -> "estou aqui" + estado atual.
  // As respostas podem viajar junto do sinal: é a rede de segurança para
  // internet móvel instável (o cliente também envia ao digitar, com debounce).
  if (acao === '/sinal') {
    if (corpo.respostas !== undefined) guardarRespostas(sala, jogador.id, corpo.respostas);
    return responderJson(res, 200, { sala: visaoSala(sala, jogador.id) });
  }

  // POST /sair {jogadorId}
  if (acao === '/sair') {
    sala.jogadores = sala.jogadores.filter(j => j.id !== jogador.id);
    if (sala.jogadores.length === 0) salas.delete(codigo);
    else if (!sala.jogadores.some(j => j.anfitriao)) sala.jogadores[0].anfitriao = true;
    return responderJson(res, 200, { ok: true });
  }

  // POST /config {jogadorId, config} -> só o anfitrião, só na espera.
  // Mudar o tamanho da partida entre rodadas vale daí em diante: a partida
  // termina quando as rodadas concluídas alcançam o novo total.
  if (acao === '/config') {
    if (!jogador.anfitriao) return responderJson(res, 403, { erro: 'Só o anfitrião muda a configuração da rodada.' });
    if (sala.fase !== 'espera') return responderJson(res, 409, { erro: 'A configuração só muda na sala de espera.' });
    const { config, erro } = validarConfig(corpo.config, sala.config);
    if (erro) return responderJson(res, 400, { erro });
    sala.config = config;
    return responderJson(res, 200, { sala: visaoSala(sala, jogador.id) });
  }

  // POST /iniciar {jogadorId, config?} -> só o anfitrião, só na espera
  if (acao === '/iniciar') {
    if (!jogador.anfitriao) return responderJson(res, 403, { erro: 'Só o anfitrião começa a rodada.' });
    if (sala.fase !== 'espera') return responderJson(res, 409, { erro: 'Já tem uma rodada acontecendo.' });
    const { config, erro } = validarConfig(corpo.config, sala.config);
    if (erro) return responderJson(res, 400, { erro });
    sala.config = config;
    sala.numeroRodada += 1;
    const categorias = sortearCategorias(sala, config.qtdCategorias);
    const agora = Date.now();
    sala.rodada = {
      numero: sala.numeroRodada,
      letra: sortearLetra(sala),
      categorias,
      inicioEm: agora,
      terminaEm: agora + config.tempoSegundos * 1000,
      encerraEm: null,
      encerradaEm: null,
      stopPor: null,
      motivoFim: null,
      respostas: {},
      nomes: {},
      votos: {}, // "jogadorId:indiceCategoria" -> [ids de quem votou anular]
      detalheFinal: null,
      totalVotantesFinal: null,
    };
    for (const j of sala.jogadores) {
      sala.rodada.respostas[j.id] = categorias.map(() => '');
      sala.rodada.nomes[j.id] = j.nome;
    }
    sala.fase = 'rodada';
    return responderJson(res, 200, { sala: visaoSala(sala, jogador.id) });
  }

  // POST /respostas {jogadorId, respostas} -> guarda o que o jogador digitou
  if (acao === '/respostas') {
    if (!guardarRespostas(sala, jogador.id, corpo.respostas))
      return responderJson(res, 409, { erro: 'A rodada já encerrou. Não dá mais para editar as respostas.' });
    return responderJson(res, 200, { sala: visaoSala(sala, jogador.id) });
  }

  // POST /stop {jogadorId, respostas?} -> encerra com fôlego de 5 segundos
  if (acao === '/stop') {
    if (sala.fase === 'encerrando')
      return responderJson(res, 409, { erro: `${sala.rodada.stopPor.nome} já apertou STOP. A rodada está encerrando.` });
    if (sala.fase !== 'rodada')
      return responderJson(res, 409, { erro: 'Não tem rodada acontecendo para apertar STOP.' });
    if (!sala.config.stopLigado)
      return responderJson(res, 409, { erro: 'O STOP está desligado nesta rodada. Vale o cronômetro.' });
    if (corpo.respostas !== undefined) guardarRespostas(sala, jogador.id, corpo.respostas);
    const preenchidas = contarPreenchidas(sala.rodada.respostas[jogador.id]);
    const minimo = minimoStop(sala.config);
    if (preenchidas < minimo)
      return responderJson(res, 409, {
        erro: `Para apertar STOP, preencha pelo menos ${minimo} de ${sala.config.qtdCategorias} categorias. Você preencheu ${preenchidas}.`,
      });
    sala.rodada.stopPor = { id: jogador.id, nome: jogador.nome };
    sala.rodada.encerraEm = Date.now() + SEGUNDOS_ENCERRAMENTO * 1000;
    sala.fase = 'encerrando';
    return responderJson(res, 200, { sala: visaoSala(sala, jogador.id) });
  }

  // POST /votar {jogadorId, alvoId, categoria} -> liga/desliga o voto de anulação.
  // Qualquer jogador presente vota, inclusive o dono da resposta (voto igual
  // aos outros) e quem entrou no meio da conferência.
  if (acao === '/votar') {
    if (sala.fase !== 'conferencia')
      return responderJson(res, 409, { erro: 'A votação só acontece na conferência, depois que a rodada encerra.' });
    const { alvoId, categoria } = corpo;
    if (!sala.rodada.nomes[alvoId] || !Number.isInteger(categoria) ||
        categoria < 0 || categoria >= sala.rodada.categorias.length)
      return responderJson(res, 400, { erro: 'Não achei essa resposta para votar.' });
    const estado = estadoResposta(sala, alvoId, categoria);
    if (estado.estado === 'branco')
      return responderJson(res, 409, { erro: 'Resposta em branco já vale zero, não precisa votar.' });
    if (estado.estado === 'letra-errada')
      return responderJson(res, 409, { erro: `Essa resposta não começa com ${sala.rodada.letra}, já vale zero sem votação.` });
    const chave = `${alvoId}:${categoria}`;
    const votantes = sala.rodada.votos[chave] || [];
    sala.rodada.votos[chave] = votantes.includes(jogador.id)
      ? votantes.filter(id => id !== jogador.id)
      : [...votantes, jogador.id];
    return responderJson(res, 200, { sala: visaoSala(sala, jogador.id) });
  }

  // POST /fechar-conferencia {jogadorId} -> só o anfitrião apura os pontos.
  // Se o anfitrião sumir, outro assume (troca automática) e pode fechar.
  if (acao === '/fechar-conferencia') {
    if (!jogador.anfitriao) return responderJson(res, 403, { erro: 'Só o anfitrião fecha a conferência e pontua.' });
    if (sala.fase !== 'conferencia')
      return responderJson(res, 409, { erro: 'Não tem conferência aberta para fechar.' });
    const pontos = pontuarRodada(sala);
    sala.rodada.detalheFinal = detalheRespostas(sala, jogador.id, pontos);
    sala.rodada.totalVotantesFinal = sala.jogadores.length;
    const pontosPorNome = {};
    for (const [id, nome] of Object.entries(sala.rodada.nomes)) {
      const total = pontos[id] ? pontos[id].total : 0;
      pontosPorNome[nome] = total;
      const chave = normalizarTexto(nome);
      const entrada = sala.placar[chave] || { nome, pontos: 0 };
      entrada.nome = nome;
      entrada.pontos += total;
      sala.placar[chave] = entrada;
    }
    sala.rodadasConcluidas += 1;
    sala.historico.push({
      numero: sala.rodadasConcluidas,
      letra: sala.rodada.letra,
      pontos: pontosPorNome,
    });
    const fimDaPartida = sala.config.rodadasPartida > 0 &&
      sala.rodadasConcluidas >= sala.config.rodadasPartida;
    sala.fase = fimDaPartida ? 'fim-partida' : 'resultado';
    return responderJson(res, 200, { sala: visaoSala(sala, jogador.id) });
  }

  // POST /nova-rodada {jogadorId} -> só o anfitrião, volta para a espera
  // mantendo jogadores, configuração, placar e histórico.
  if (acao === '/nova-rodada') {
    if (!jogador.anfitriao) return responderJson(res, 403, { erro: 'Só o anfitrião chama a próxima rodada.' });
    if (sala.fase !== 'resultado') return responderJson(res, 409, { erro: 'A rodada ainda não terminou.' });
    sala.fase = 'espera';
    sala.rodada = null;
    return responderJson(res, 200, { sala: visaoSala(sala, jogador.id) });
  }

  // POST /nova-partida {jogadorId} -> no fim da partida, zera placar e
  // histórico e volta para a espera com a mesma turma e configurações.
  if (acao === '/nova-partida') {
    if (!jogador.anfitriao) return responderJson(res, 403, { erro: 'Só o anfitrião começa uma nova partida.' });
    if (sala.fase !== 'fim-partida') return responderJson(res, 409, { erro: 'A partida ainda não terminou.' });
    zerarPartida(sala);
    sala.fase = 'espera';
    sala.rodada = null;
    return responderJson(res, 200, { sala: visaoSala(sala, jogador.id) });
  }

  // POST /zerar-placar {jogadorId} -> só o anfitrião, na sala de espera.
  // Zera placar, histórico e a contagem de rodadas da partida.
  if (acao === '/zerar-placar') {
    if (!jogador.anfitriao) return responderJson(res, 403, { erro: 'Só o anfitrião zera o placar.' });
    if (sala.fase !== 'espera') return responderJson(res, 409, { erro: 'O placar só zera na sala de espera.' });
    zerarPartida(sala);
    return responderJson(res, 200, { sala: visaoSala(sala, jogador.id) });
  }

  return responderJson(res, 405, { erro: 'Método não permitido.' });
}

const TIPOS = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function servirArquivo(res, url) {
  let caminho = url.pathname === '/' ? '/index.html' : url.pathname;
  caminho = path.normalize(caminho).replace(/^(\.\.[/\\])+/, '');
  const arquivo = path.join(PASTA_CLIENTE, caminho);
  if (!arquivo.startsWith(PASTA_CLIENTE)) { res.writeHead(403); return res.end('Proibido'); }
  fs.readFile(arquivo, (erro, conteudo) => {
    if (erro) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Não encontrado'); }
    res.writeHead(200, { 'Content-Type': TIPOS[path.extname(arquivo)] || 'application/octet-stream' });
    res.end(conteudo);
  });
}

const servidor = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/')) await tratarApi(req, res, url);
    else servirArquivo(res, url);
  } catch (e) {
    responderJson(res, 500, { erro: 'Algo deu errado no servidor. Tente de novo.' });
  }
});

servidor.listen(PORTA, () => {
  console.log(`Adedonha da Família rodando em http://localhost:${PORTA}`);
});
