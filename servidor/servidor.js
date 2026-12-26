// Adedonha da Família — servidor central (Etapa 2: rodada)
// Node puro, sem dependências. Guarda as salas em memória.
// Serve também os arquivos do cliente (PWA) na mesma porta.
//
// Fases da sala: 'espera' -> 'rodada' -> 'encerrando' -> 'resultado' -> 'espera'...
// O servidor é a fonte da verdade: sorteia letra/categorias, controla o
// cronômetro (terminaEm) e só revela as respostas de todos no resultado.
// A pontuação 10/5/0 é a Etapa 3; o estado já guarda respostas por jogador
// (rodada.respostas) e nomes (rodada.nomes) para facilitar essa etapa.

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

const CONFIG_PADRAO = { qtdCategorias: 8, tempoSegundos: 90, stopLigado: true, stopMinimo: 'metade' };

// salas: codigo -> { codigo, jogadores, fase, config, rodada, numeroRodada, letrasUsadas, criadaEm }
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

// Avança a fase conforme o relógio do servidor (chamado a cada pedido e no relógio geral).
function atualizarFase(sala) {
  const agora = Date.now();
  if (sala.fase === 'rodada' && sala.rodada && agora >= sala.rodada.terminaEm) {
    sala.fase = 'resultado';
    sala.rodada.motivoFim = 'tempo';
    sala.rodada.encerradaEm = sala.rodada.terminaEm;
  } else if (sala.fase === 'encerrando' && sala.rodada && agora >= sala.rodada.encerraEm) {
    sala.fase = 'resultado';
    sala.rodada.motivoFim = 'stop';
    sala.rodada.encerradaEm = sala.rodada.encerraEm;
  }
}

function limparSalasVelhas() {
  const agora = Date.now();
  for (const [codigo, sala] of salas) {
    atualizarFase(sala);
    // remove jogadores sem sinal há mais de 60s (as respostas deles ficam na rodada)
    sala.jogadores = sala.jogadores.filter(j => agora - j.ultimoSinal < 60000);
    if (sala.jogadores.length === 0) salas.delete(codigo);
    else if (!sala.jogadores.some(j => j.anfitriao)) sala.jogadores[0].anfitriao = true;
  }
}
setInterval(limparSalasVelhas, 1000);

function visaoRodada(sala, jogadorId) {
  const r = sala.rodada;
  if (!r) return null;
  const agora = Date.now();
  const fimEfetivo = sala.fase === 'encerrando' ? r.encerraEm : r.terminaEm;
  const visao = {
    numero: r.numero,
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
  // As respostas de todos só aparecem no resultado (Etapa 3 pontua em cima disto).
  if (sala.fase === 'resultado') {
    visao.respostasDeTodos = Object.keys(r.nomes).map(id => ({
      jogadorId: id,
      nome: r.nomes[id],
      respostas: r.respostas[id] || r.categorias.map(() => ''),
    }));
  }
  return visao;
}

function visaoSala(sala, jogadorId) {
  atualizarFase(sala);
  return {
    codigo: sala.codigo,
    fase: sala.fase,
    config: sala.config,
    numeroRodada: sala.numeroRodada,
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

// Valida a configuração vinda do anfitrião. A tela oferece 6/8/10/12 categorias
// e 60/90/120 segundos; o servidor aceita tempos de 3 a 180s (flexibilidade e teste).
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
      numeroRodada: 0, letrasUsadas: [],
    };
    salas.set(codigo, sala);
    return responderJson(res, 201, { voce: { id: jogador.id }, sala: visaoSala(sala, jogador.id) });
  }

  const m = url.pathname.match(/^\/api\/salas\/([A-Za-z0-9]{6})(\/entrar|\/sair|\/sinal|\/config|\/iniciar|\/respostas|\/stop|\/nova-rodada)?$/);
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

  // POST /config {jogadorId, config} -> só o anfitrião, só na espera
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
    const categorias = embaralhar(CATEGORIAS).slice(0, config.qtdCategorias);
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

  // POST /nova-rodada {jogadorId} -> só o anfitrião, volta para a espera
  if (acao === '/nova-rodada') {
    if (!jogador.anfitriao) return responderJson(res, 403, { erro: 'Só o anfitrião chama a próxima rodada.' });
    if (sala.fase !== 'resultado') return responderJson(res, 409, { erro: 'A rodada ainda não terminou.' });
    sala.fase = 'espera';
    sala.rodada = null;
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
