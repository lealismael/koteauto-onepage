import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, collectPages } from './build-site.mjs';

const page = (url, date = '2026-10-01', extra = '') => `
<link href="${url}" rel="canonical"><meta content="Descrição" name="description">
${extra}<script type="application/ld+json">{"@type":"WebPage","dateModified":"${date}"}</script>`;

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'koteauto-site-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'index.html'), page('https://www.koteauto.com.br/'));
  return dir;
}

test('build mantém datas editoriais, inclui nova URL e exclui estudos do pacote', async t => {
  const dir = await fixture(t);
  await writeFile(join(dir, 'guia.html'), page('https://www.koteauto.com.br/guia', '2026-10-02'));
  await mkdir(join(dir, 'claude-lab'));
  await writeFile(join(dir, 'claude-lab', 'ensaio.html'), 'privado');
  await writeFile(join(dir, 'README.md'), 'interno');
  await mkdir(join(dir, 'assets'));
  await writeFile(join(dir, 'assets', 'style.css'), 'body{}');
  await build(dir);
  const xml = await readFile(join(dir, 'dist', 'sitemap.xml'), 'utf8');
  assert.match(xml, /<loc>https:\/\/www.koteauto.com.br\/guia<\/loc>/);
  assert.match(xml, /<lastmod>2026-10-01<\/lastmod>/);
  assert.match(xml, /<lastmod>2026-10-02<\/lastmod>/);
  assert.ok(!(await readdir(join(dir, 'dist'))).includes('claude-lab'));
  assert.ok(!(await readdir(join(dir, 'dist'))).includes('README.md'));
  assert.equal(await readFile(join(dir, 'dist', 'assets', 'style.css'), 'utf8'), 'body{}');
  await build(dir);
  assert.equal(await readFile(join(dir, 'dist', 'sitemap.xml'), 'utf8'), xml);
});

test('não inclui página noindex no sitemap', async t => {
  const dir = await fixture(t);
  await writeFile(join(dir, 'rascunho.html'), '<meta name="robots" content="noindex, follow">');
  assert.equal((await collectPages(dir)).length, 1);
});

test('rejeita canonical errado e data inválida', async t => {
  const dir = await fixture(t);
  await writeFile(join(dir, 'guia.html'), page('https://outro.com/guia'));
  await assert.rejects(collectPages(dir), /canonical/);
  await writeFile(join(dir, 'guia.html'), page('https://www.koteauto.com.br/guia', '2026-02-30'));
  await assert.rejects(collectPages(dir), /inválida/);
});

test('versão do CSS muda apenas quando seu conteúdo muda', async t => {
  const dir = await fixture(t);
  await mkdir(join(dir, 'assets'));
  await writeFile(join(dir, 'assets', 'style.css'), 'body{color:red}');
  await writeFile(join(dir, 'index.html'), page('https://www.koteauto.com.br/') + '<link href="/assets/style.css?v=antiga" rel="stylesheet">');
  await build(dir);
  const first = await readFile(join(dir, 'dist', 'index.html'), 'utf8');
  assert.match(first, /style\.css\?v=[a-f0-9]{12}/);
  await build(dir);
  assert.equal(await readFile(join(dir, 'dist', 'index.html'), 'utf8'), first);
  await writeFile(join(dir, 'assets', 'style.css'), 'body{color:green}');
  await build(dir);
  assert.notEqual(await readFile(join(dir, 'dist', 'index.html'), 'utf8'), first);
});

const siteFile = name => readFile(new URL('../' + name, import.meta.url), 'utf8');
const textOf = html => html.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
const graph = html => JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1])['@graph'];

test('o aviso publicado preserva o SHA-256, o texto e a estrutura de privacy-v2', async () => {
  const source = await siteFile('scripts/fixtures/privacy-v2.md');
  assert.equal(createHash('sha256').update(source, 'utf8').digest('hex'),
    'b0b959442c2ac692653b8e9ae0b3f1da61d9ca0905a2b7fd5cf1256c180be4f4');
  const page = await siteFile('privacidade-e-dados.html');
  const article = page.match(/<article id="privacy-v2">([\s\S]*?)<\/article>/)[1];
  const expected = source.replace(/^(### |- )/gm, '').replaceAll('**', '').replace(/\s+/g, ' ');
  assert.equal(textOf(article), expected);
  const headings = [...article.matchAll(/<(h[12])>(.*?)<\/\1>/g)].map(m => [m[1], m[2]]);
  assert.deepEqual(headings, [...source.matchAll(/^### (.+)$/gm)].map((m, i) => [i ? 'h2' : 'h1', m[1]]));
  assert.deepEqual([...article.matchAll(/<strong>(.*?)<\/strong>/g)].map(m => m[1]),
    [...source.matchAll(/\*\*(.*?)\*\*/g)].map(m => m[1]));
  assert.deepEqual([...article.matchAll(/<li>(.*?)<\/li>/g)].map(m => m[1]),
    [...source.matchAll(/^- (.+)$/gm)].map(m => m[1]));
  assert.ok(!graph(page).some(item => item['@type'] === 'FAQPage'));
});

test('as perguntas e respostas visíveis coincidem com FAQPage, na mesma ordem', async () => {
  const html = await siteFile('perguntas-frequentes.html');
  const questions = graph(html).find(item => item['@type'] === 'FAQPage').mainEntity;
  const faq = html.split('<section><h2>Quer mais detalhes?')[0];
  const visible = [...faq.matchAll(/<section><h2>(.*?)<\/h2><p>(.*?)<\/p><\/section>/gs)];
  assert.equal(visible.length, 17);
  assert.deepEqual(questions.map(q => [q.name, q.acceptedAnswer.text]),
    visible.map(([, title, body]) => [textOf(title), textOf(body)]));
});

test('o atalho da lista usa redirect temporário, fora do sitemap e sem formulário local', async () => {
  const { redirects } = JSON.parse(await siteFile('vercel.json'));
  assert.deepEqual(redirects.find(r => r.source === '/avise-me'),
    { source: '/avise-me', destination: 'https://app.koteauto.com.br/avise-me', permanent: false });
  assert.doesNotMatch(await siteFile('sitemap.xml'), /avise-me/);
  for (const { file } of await collectPages(fileURLToPath(new URL('../', import.meta.url)))) {
    const page = await siteFile(file);
    assert.match(page, /<footer\b[^>]*>[\s\S]*?<a href="\/avise-me">Quero ser avisado<\/a>/, file);
    assert.doesNotMatch(page, /<form\b|app\.koteauto\.com\.br|cadastro público|lista de espera|credencia/i, file);
  }
});

test('o convite da loja abre um e-mail com assunto, campos e declaração completos', async () => {
  const page = await siteFile('para-concessionarias.html');
  const href = page.match(/<a class="btn" href="(mailto:[^"]+)">Tenho interesse<\/a>/)[1];
  const url = new URL(href.replaceAll('&amp;', '&'));
  assert.equal(url.pathname, 'contato@koteauto.com.br');
  assert.equal(url.searchParams.get('subject'), 'Interesse no piloto da KoteAuto');
  assert.equal(url.searchParams.get('body'), [
    'Nome da loja:', 'Cidade/Estado:', 'Marcas com que trabalha:', 'Novos, seminovos ou os dois:',
    'Seu nome e cargo:', 'Telefone (opcional):', '',
    'Temos interesse em participar do piloto da KoteAuto quando ele estiver disponível na nossa região. Sabemos que a plataforma está em desenvolvimento e que a participação depende de formalização futura com a empresa responsável. Esta manifestação é gratuita e não obriga nenhuma das partes.',
  ].join('\r\n'));
});
