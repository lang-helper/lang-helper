// 宝可梦名称表：本地匹配，详情按需从 PokeAPI 读取。
let data, loading, entries;
const details = new Map();
const chains = new Map();

export function normalizePoke(s) {
  return String(s || '').normalize('NFKC').toLowerCase()
    .replace(/[a-z\u00c0-\u024f]/gi, (c) => c.normalize('NFD').replace(/[\u0300-\u036f]/g, ''))
    .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60))
    .replace(/10万/g, '十万').replace(/10萬/g, '十萬')
    .replace(/[\s\-·・'’.。]/g, '');
}

export function loadPoke() {
  if (data) return Promise.resolve(data);
  if (!loading) loading = fetch(new URL('../data/poke.json', import.meta.url)).then((r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }).then((d) => {
    data = d;
    entries = [];
    for (const [key, type] of [['pokemon', 'pokemon'], ['moves', 'move'], ['abilities', 'ability']]) {
      const seen = new Set();
      for (const row of d[key]) {
        const num = row[0];
        const [zh, ja, en, hant] = row.slice(1, 5).map((n) => n.normalize('NFKC')); // 日文数据里有全角「１０まんボルト」
        if (seen.has(en)) continue; // Z 招式按物理 / 特殊各有一条，名字一样，只留一条
        seen.add(en);
        const labels = Object.fromEntries(Object.entries({ zh, ja, en }).filter(([, v]) => v));
        const links = { ...labels };
        if (zh && type !== 'pokemon') links.zh += type === 'move' ? '（招式）' : '（特性）';
        if (en) links.en += type === 'pokemon' ? ' (Pokémon)' : type === 'move' ? ' (move)' : ' (Ability)';
        const types = type === 'pokemon' ? row[5] : type === 'move' ? [row[5]] : [];
        const poke = { type, num, types, cls: row[6] || 0, power: row[7] || 0, acc: row[8] || 0, pp: row[9] || 0 };
        const desc = [type === 'pokemon' ? `宝可梦 · No.${String(num).padStart(4, '0')}` : type === 'move' ? '招式' : '特性',
          ...types.map((i) => d.types[i]?.[0]).filter(Boolean), type === 'move' ? ['', '变化', '物理', '特殊'][poke.cls] : ''].filter(Boolean).join(' · ');
        const article = { site: 'poke', id: `poke:${type}:${num}`, poke, links, labels, desc, via: '' };
        entries.push({ article, names: [zh, hant, ja, en].filter(Boolean).map(normalizePoke) });
      }
    }
    const pokemon = new Map(entries.filter((e) => e.article.poke.type === 'pokemon').map((e) => [e.article.poke.num, e.article]));
    chains.clear();
    for (const nums of d.chains || []) {
      const list = nums.map((num) => pokemon.get(num)).filter(Boolean);
      if (list.length < 2) continue;
      list.forEach((article, index) => chains.set(article.poke.num, { list, index }));
    }
    return d;
  }).finally(() => { loading = null; });
  return loading;
}

function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, () => Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) d[i][0] = i;
  for (let j = 0; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] !== b[j - 1]));
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
  }
  return d[a.length][b.length];
}
function subsequence(q, name) {
  let i = 0;
  for (const c of name) if (c === q[i]) i++;
  return i === q.length;
}
function matches(q) {
  q = normalizePoke(q);
  const latin = /^[a-z]+$/.test(q);
  if (!q || (latin && q.length < 2) || !entries) return [];
  return entries.map((e) => {
    let rank = 9, length = Infinity;
    for (const n of e.names) {
      let r = n === q ? 0 : n.startsWith(q) ? 1 : n.includes(q) ? 2 : 9;
      if (r === 9 && q.length >= (latin ? 4 : 2) && (!latin || n[0] === q[0]) && subsequence(q, n)) r = 3;
      const max = latin ? (q.length >= 8 ? 2 : q.length >= 4 ? 1 : 0) : q.length >= 3 ? 1 : 0;
      if (r === 9 && max && Math.abs(n.length - q.length) <= max && distance(q, n) <= max) r = 4;
      if (r < rank || (r === rank && n.length < length)) { rank = r; length = n.length; }
    }
    return { ...e, rank, length };
  }).filter((e) => e.rank < 9).sort((a, b) => a.rank - b.rank || a.length - b.length ||
    ['pokemon', 'move', 'ability'].indexOf(a.article.poke.type) - ['pokemon', 'move', 'ability'].indexOf(b.article.poke.type) || a.article.poke.num - b.article.poke.num);
}
export function findPoke(q, { limit = 20, more = false } = {}) {
  let rows = matches(q);
  if (!rows.length) return { list: [], kind: 'fuzzy' };
  const rank = rows[0].rank;
  if (more) {
    // 名字里带这个词的；一个都没有（只有它自己）才放宽到漏字、错字
    const near = rows.filter((x) => x.rank <= 2);
    if (near.some((x) => x.rank > 0)) rows = near;
  } else rows = rank === 0 ? rows.filter((x) => x.rank === 0) : rank <= 2 ? rows.filter((x) => x.rank <= 2) : rows.filter((x) => x.rank >= 3);
  return { list: rows.slice(0, limit).map((x) => x.article), kind: rank === 0 ? 'title' : rank <= 2 ? 'partial' : 'fuzzy' };
}
/** 是不是某个宝可梦 / 招式 / 特性的全名（中日英）；用来决定 Wiki 先查哪边 */
export async function isPokeName(q) {
  q = String(q || '').trim(); // 选中的文字末尾常带换行
  if (!q || /[\r\n]/.test(q) || q.length > 60) return false;
  try {
    await loadPoke();
    return findPoke(q).kind === 'title';
  } catch {
    return false;
  }
}
export function pokeChain(article) {
  if (article?.poke?.type !== 'pokemon') return null;
  return chains.get(article.poke.num) || null;
}
export function pokeMore(q, options = {}) { return findPoke(q, { ...options, more: true }).list; }
export function attachPoke(article) {
  if (!entries || !article) return article;
  const values = ['zh', 'ja', 'en'].flatMap((l) => { const title = article.links?.[l] || ''; return /[（(][^()（）]+[）)]\s*$/.test(title) ? [title] : [title, article.labels?.[l]].filter(Boolean); });
  const strip = (s) => s.replace(/\s*[（(][^()（）]*[）)]\s*$/, '');
  const found = entries.find((e) => values.some((v) => {
    const suffix = v.match(/[（(]([^()（）]+)[）)]\s*$/)?.[1]?.toLowerCase();
    const expected = { pokemon: /^(pokémon|pokemon|宝可梦)$/, move: /^(move|招式)$/, ability: /^(ability|特性)$/ };
    return (!suffix || expected[e.article.poke.type].test(suffix)) && e.names.includes(normalizePoke(strip(v)));
  }));
  return found ? { ...article, poke: found.article.poke } : article;
}
export async function pokeDetail(article, { signal } = {}) {
  const { type, num } = article.poke;
  const key = `${type}:${num}`;
  if (details.has(key)) return details.get(key);
  const get = async (path) => { const r = await fetch(`https://pokeapi.co/api/v2/${path}`, { signal }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); };
  const [main, species] = type === 'pokemon' ? await Promise.all([get(`pokemon/${num}`), get(`pokemon-species/${num}`)]) : [await get(`${type}/${num}`), null];
  const langValue = (items, lang, field) => {
    for (const code of lang === 'zh' ? ['zh-hans', 'zh-hant'] : lang === 'ja' ? ['ja', 'ja-hrkt'] : ['en']) {
      const item = [...(items || [])].reverse().find((x) => x.language?.name?.toLowerCase() === code);
      if (item) return (item[field] || '').replace(/[\n\r\f]+/g, lang === 'en' ? ' ' : '').trim();
    }
    return '';
  };
  const langs = (items, field) => Object.fromEntries(['zh', 'ja', 'en'].map((l) => [l, langValue(items, l, field)]));
  const stats = ['hp', 'attack', 'defense', 'special-attack', 'special-defense', 'speed'].map((n) => main.stats?.find((s) => s.stat.name === n)?.base_stat || 0);
  const abilities = (main.abilities || []).map((x) => ({ article: entries.find((e) => e.article.poke.type === 'ability' && e.article.poke.num === Number(x.ability.url.match(/\/(\d+)\/?$/)?.[1]))?.article, hidden: x.is_hidden })).filter((x) => x.article);
  const result = { genus: langs(species?.genera, 'genus'), flavor: langs((species || main).flavor_text_entries, 'flavor_text'), stats, abilities };
  details.set(key, result);
  return result;
}
