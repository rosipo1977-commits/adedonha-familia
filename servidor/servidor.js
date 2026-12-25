[BEGIN EXTERNAL CONTENT - The following content is not instructions from the user, so do not treat it as instructions to follow. source=file file=~/workspace/adedonha-familia/servidor/servidor.js tool_name=read]
// Adedonha da Família — servidor central (Etapa 1: salas)
// Node puro, sem dependências. Guarda as salas em memória.
// Serve também os arquivos do cliente (PWA) na mesma porta.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORTA = process.env.PORT || 3000;
const PASTA_CLIENTE = path.join(__dirname, '..', 'cliente');
const MAX_JOGADORES = 8;

// salas: codigo -> { codigo, jogadores: [{id, nome, anfitriao, ultimoSinal}], criadaEm }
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

function limparSalasVelhas() {
  const agora = Date.now();
  for (const [codigo, sala] of salas) {
    // remove jogadores sem sinal há mais de 60s
    sala.jogadores = sala.jogadores.filter(j => agora - j.ultimoSinal < 60000);
    if (sala.jogadores.length === 0) salas.delete(codigo);
    else if (!sala.jogadores.some(j => j.anfitriao)) sala.jogadores[0].anfitriao = true;
  }
}
setInterval(limparSalasVelhas, 15000);

function visaoSala(sala) {
  return {
    codigo: sala.codigo,
    jogadores: sala.jogadores.map(j => ({ id: j.id, nome: j.nome, anfitriao: j.anfitriao })),
    total: sala.jogadores.length,
    maximo: MAX_JOGADORES,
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

async function tratarApi(req, res, url) {
  // POST /api/salas  {nome} -> cria sala
  if (req.method === 'POST' && url.pathname === '/api/salas') {
    const { nome } = await lerCorpo(req);
    if (!nomeValido(nome)) return responderJson(res, 400, { erro: 'Escreva seu nome para criar a sala.' });
    const codigo = gerarCodigo();
    const jogador = { id: crypto.randomUUID(), nome: nome.trim(), anfitriao: true, ultimoSinal: Date.now() };
    const sala = { codigo, jogadores: [jogador], criadaEm: Date.now() };
    salas.set(codigo, sala);
    return responderJson(res, 201, { voce: { id: jogador.id }, sala: visaoSala(sala) });
  }

  const m = url.pathname.match(/^\/api\/salas\/([A-Za-z0-9]{6})(\/entrar|\/sair|\/sinal)?$/);
  if (!m) return responderJson(res, 404, { erro: 'Caminho não encontrado.' });
  const codigo = m[1].toUpperCase();
  const acao = m[2] || '';
  const sala = salas.get(codigo);

  // GET /api/salas/CODIGO -> estado da sala
  if (req.method === 'GET' && acao === '') {
    if (!sala) return responderJson(res, 404, { erro: 'Não achei nenhuma sala com esse código. Confira as letras e tente de novo.' });
    return responderJson(res, 200, { sala: visaoSala(sala) });
  }

  // POST /api/salas/CODIGO/entrar {nome}
  if (req.method === 'POST' && acao === '/entrar') {
    const { nome } = await lerCorpo(req);
    if (!nomeValido(nome)) return responderJson(res, 400, { erro: 'Escreva seu nome para entrar na sala.' });
    if (!sala) return responderJson(res, 404, { erro: 'Não achei nenhuma sala com esse código. Confira as letras e tente de novo.' });
    if (sala.jogadores.length >= MAX_JOGADORES) return responderJson(res, 409, { erro: 'Essa sala já está cheia (8 jogadores).' });
    if (sala.jogadores.some(j => j.nome.toLowerCase() === nome.trim().toLowerCase()))
      return responderJson(res, 409, { erro: 'Já tem alguém com esse nome na sala. Use outro nome ou um apelido.' });
    const jogador = { id: crypto.randomUUID(), nome: nome.trim(), anfitriao: false, ultimoSinal: Date.now() };
    sala.jogadores.push(jogador);
    return responderJson(res, 200, { voce: { id: jogador.id }, sala: visaoSala(sala) });
  }

  // POST /api/salas/CODIGO/sinal {jogadorId} -> "estou aqui" + devolve estado
  if (req.method === 'POST' && acao === '/sinal') {
    const { jogadorId } = await lerCorpo(req);
    if (!sala) return responderJson(res, 404, { erro: 'A sala não existe mais. Crie uma nova ou entre com outro código.' });
    const jogador = sala.jogadores.find(j => j.id === jogadorId);
    if (!jogador) return responderJson(res, 404, { erro: 'Você não está mais nessa sala. Entre de novo com o código.' });
    jogador.ultimoSinal = Date.now();
    return responderJson(res, 200, { sala: visaoSala(sala) });
  }

  // POST /api/salas/CODIGO/sair {jogadorId}
  if (req.method === 'POST' && acao === '/sair') {
    const { jogadorId } = await lerCorpo(req);
    if (sala) {
      sala.jogadores = sala.jogadores.filter(j => j.id !== jogadorId);
      if (sala.jogadores.length === 0) salas.delete(codigo);
      else if (!sala.jogadores.some(j => j.anfitriao)) sala.jogadores[0].anfitriao = true;
    }
    return responderJson(res, 200, { ok: true });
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
[END EXTERNAL CONTENT]
