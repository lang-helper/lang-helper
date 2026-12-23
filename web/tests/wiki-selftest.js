// 名词查询自测：依次（串行，避免被限流）跑几个查询，把结果写到页面上。
import { loadPoke, findPoke, pokeMore, pokeChain, isPokeName } from '../js/poke.js';
import { searchTerms, getJaSummary, guessTerms } from '../js/wiki.js';

const out = document.getElementById('out');
const lines = [];
const log = (s) => {
  lines.push(s);
  out.textContent = lines.join('\n');
};
const brief = (c) => `${c.ja || '（无日文）'} | ${c.zh} | ${c.en} | ${c.desc.slice(0, 20)}${c.jaAliases?.length ? ' | 别名:' + c.jaAliases.slice(0, 3).join('、') : ''}`;

// 每步之间停一下，别触发 Wikimedia 的限流（?gap=秒，默认 0）
const gap = Number(new URLSearchParams(location.search).get('gap') || 0) * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  try {
    for (const [q, expected] of [['皮卡丘', true], ['ピカチュウ', true], ['Pikachu', true], ['静电', true], ['10万伏特', true], ['thunderblot', false], ['', false], ['皮卡丘\n', true], ['皮卡丘\n雷丘', false], ['x'.repeat(61), false]]) {
      log('POKE 名称判断 ' + JSON.stringify(q) + ': ' + ((await isPokeName(q)) === expected ? 'PASS' : 'FAIL'));
    }
    await loadPoke();
    const pika = pokeChain(findPoke('Pikachu').list[0]);
    const eevee = pokeChain(findPoke('Eevee').list[0]);
    log('POKE 皮卡丘进化链: ' + (pika?.list.map((a) => a.poke.num).join(',') === '172,25,26' && pika.index === 1 ? 'PASS' : 'FAIL'));
    log('POKE 伊布进化链: ' + (eevee?.list[0].poke.num === 133 ? 'PASS' : 'FAIL'));
    log('POKE 肯泰罗无进化链: ' + (pokeChain(findPoke('Tauros').list[0]) === null ? 'PASS' : 'FAIL'));
    log('POKE 招式无进化链: ' + (pokeChain(findPoke('Thunderbolt').list[0]) === null ? 'PASS' : 'FAIL'));
    const checks = [['皮卡丘','Pikachu'], ['ピカチュウ','Pikachu'], ['pikachu','Pikachu'], ['10万伏特','Thunderbolt'], ['十萬伏特','Thunderbolt'], ['10まんボルト','Thunderbolt'], ['thunder','Thunderbolt'], ['伏特','Thunderbolt'], ['皮丘','Pikachu'], ['thunderblot','Thunderbolt'], ['静电','Static'], ['static','Static']];
    for (const [q, expected] of checks) {
      const list = q === '皮丘' || q === 'thunder' ? pokeMore(q, { limit: 100 }) : findPoke(q, { limit: 100 }).list;
      log('POKE ' + q + ': ' + (list.some((a) => a.labels.en === expected) ? 'PASS' : 'FAIL'));
    }
    log('POKE 无关词: ' + (!findPoke('完全无关的词').list.length ? 'PASS' : 'FAIL'));
  } catch (e) { log('POKE ERROR ' + e.message); }
  for (const q of ['电饭煲', 'convenience store', '根回し', '电饭锅']) {
    await sleep(gap);
    const t0 = performance.now();
    try {
      const list = await searchTerms(q);
      log(`SEARCH ${q} (${Math.round(performance.now() - t0)}ms, ${list.length})`);
      for (const c of list.slice(0, 3)) log('  ' + brief(c));
    } catch (e) {
      log(`SEARCH ${q} ERROR ${e.code || ''} ${e.message}`);
    }
  }
  await sleep(gap);
  try {
    const s = await getJaSummary('炊飯器');
    log('SUMMARY 炊飯器: ' + s.extract.slice(0, 50));
  } catch (e) {
    log('SUMMARY ERROR ' + e.message);
  }
  await sleep(gap);
  try {
    const t0 = performance.now();
    const { candidates } = await guessTerms('煮饭的那个电器');
    log(`GUESS (${Math.round(performance.now() - t0)}ms)`);
    for (const c of candidates)
      log(`  ${c.ja} (${c.reading}) → ${c.verified ? '✓ ' + c.verified.ja + ' ' + c.verified.id : c.verifyFailed ? '验证失败' : '没找到条目'}`);
  } catch (e) {
    log(`GUESS ERROR ${e.code || ''} ${e.message}`);
  }
  log('DONE');
})();
