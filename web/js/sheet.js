// 安卓 App 的页面（sheet.html），全屏布局（小窗打开时铺满小窗）。
// 入口：桌面图标 / 悬浮球（空输入框），或者选中文字后菜单里的「lang-helper」（部分手机的菜单里没有）。
//
// 只有一个画面，两种状态：
// ① 输入：原文（占满中间，回车 = 翻译）、目标语言（两个候选都显示，点选）、「翻译」「润色」两个大按钮
// ② 结果（body.has-result）：原文框缩小（全屏约 1/3 屏，半屏约两行），结果卡片从上往下排、
//    上下滚动（Yandex → Google → DeepSeek）。点原文框 / ‹ / 返回键 → 回到 ①。
//    像一个词时 DeepSeek 先收起来，点它才查询。润色只有一张 DeepSeek 卡片（标出改动、给要点）。
//
// 和安卓壳的约定（window.AndroidBridge）：
//   getInitial() → '{"text": "...", "readonly": true|false, "source": "select"|"launcher", "window": "half"|"full"}'
//     window=half：选中文字进来的透明窗口（SelectActivity），卡片只占下半屏，点上面透明的地方关闭
//   postMessage('{"action":"close"}' | '{"action":"replace","text":"..."}')
//   copy(text) / paste() → 剪贴板文字 / showKeyboard()
//   返回键：壳调用 window.lhBack()

import { isPokeName } from './poke.js';
import { getSettings, saveSettings } from './settings.js';
import { MODES, PROMPT_VERSION, buildMessages } from './prompts.js';
import { streamChat } from './llm.js';
import { splitOutput } from './output.js';
import { detectKind } from './detect.js';
import { diff, renderDiff } from './diff.js';
import * as store from './history.js';
import { yandexTranslate } from './yandex.js';
import { googleTranslate } from './google.js';
import { sendToShell, shellCopy, shellPaste, shellKeyboard, shellKind } from './bridge.js';
import { LANG, sourceLang, isAmbiguousHan, targetsFor, looksLikeTerm } from './lang.js';

const $ = (id) => document.getElementById(id);
const el = {
  sheet: $('sheet'),
  title: $('title'),
  srcCard: $('src-card'),
  src: $('src'),
  detect: $('detect'),
  targets: $('targets'),
  results: $('results'),
  toast: $('toast'),
};

const ICON = {
  copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>',
  replace: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="13.5" width="17" height="7" rx="2"/><path d="M12 3v8M8.5 7.5L12 11l3.5-3.5"/></svg>', // 箭头落进输入框 = 放回原文的地方
  diff: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v8M8 8h8M8 18h8"/></svg>',
};

const state = {
  readonly: true, // 原文所在的地方能不能改（能改才显示「替换」）
  srcOverride: null, // 只有汉字时手动指定 'zh' | 'ja'
  lastSrc: 'zh',
  ctrl: null,
  result: { yandex: '', google: '', deepseek: '' },
  lazy: null, // 像一个词时：DeepSeek 等点它才查询
  title: '', // 执行后标题栏显示的「翻译 · 中文 → 日语」
};

// ───────────────────────── 小工具 ─────────────────────────

function make(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function actButton(svg, label, cls = 'act') {
  const b = make('button', cls);
  b.type = 'button';
  b.innerHTML = svg; // 固定的图标字符串，不含用户数据
  b.append(label);
  return b;
}

let toastTimer;
function toast(msg) {
  el.toast.textContent = msg;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.toast.hidden = true), 1400);
}

async function copyText(text) {
  if (shellCopy(text)) return true;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

const langAttr = (l) => (l === 'zh' ? 'zh-CN' : l);

function srcOf(text) {
  return sourceLang(text, { override: state.srcOverride, fallback: state.lastSrc });
}

// ───────────────────────── 打开 / 关闭 ─────────────────────────

function readInitial() {
  try {
    if (window.AndroidBridge && typeof window.AndroidBridge.getInitial === 'function') {
      return JSON.parse(window.AndroidBridge.getInitial() || '{}');
    }
  } catch {
    /* ignore */
  }
  // 在电脑浏览器里测试：sheet.html?text=...&readonly=0
  const sp = new URLSearchParams(location.search);
  return {
    text: sp.get('text') || '',
    readonly: sp.get('readonly') !== '0',
    source: sp.get('text') ? 'select' : 'launcher',
    window: sp.get('window') || 'full',
  };
}

// 草稿：点齿轮进设置页再回来，这一页会重新加载；用 sessionStorage 记住刚才打的字。
// 安卓里每次打开 App 是新的网页窗口（sessionStorage 是空的），所以不会把上一次的字带过来。
// initial 用来确认是「同一次打开」：选中别的文字重新打开时，以新选中的文字为准。
const DRAFT_KEY = 'lh.sheetDraft';
function restoreDraft(initial) {
  try {
    const d = JSON.parse(sessionStorage.getItem(DRAFT_KEY) || 'null');
    if (d && d.initial === initial && typeof d.text === 'string') return d.text;
  } catch {
    /* ignore */
  }
  return initial;
}
function saveDraft(initial) {
  try {
    sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ initial, text: el.src.value }));
  } catch {
    /* ignore */
  }
}

function closeSheet() {
  cancel();
  if (shellKind()) sendToShell({ action: 'close' });
  else toast('（浏览器里测试：这里会关闭 App）');
}

// 半屏弹窗：按住标题栏往下拖关闭；拖得不够远就弹回去。标题栏里的按钮照常点
function bindDrag() {
  const head = el.sheet.querySelector('.sh-head');
  let drag = null;
  head.addEventListener('pointerdown', (ev) => {
    if (drag || !ev.isPrimary || ev.button !== 0 || ev.target.closest('button, a')) return;
    drag = { id: ev.pointerId, y0: ev.clientY, dy: 0, y: ev.clientY, t: ev.timeStamp, v: 0 };
    head.setPointerCapture(ev.pointerId);
  });
  head.addEventListener('pointermove', (ev) => {
    if (ev.pointerId !== drag?.id) return;
    const dt = ev.timeStamp - drag.t;
    if (dt > 0) drag.v = (ev.clientY - drag.y) / dt; // px/ms
    drag.y = ev.clientY;
    drag.t = ev.timeStamp;
    drag.dy = Math.max(0, ev.clientY - drag.y0);
    el.sheet.style.transform = `translateY(${drag.dy}px)`;
  });
  const end = (ev) => {
    if (ev.pointerId !== drag?.id) return;
    const { dy, v, t } = drag;
    drag = null;
    el.sheet.style.transform = '';
    if (!dy) return;
    // 停住一会儿再松手不算「快速下拉」
    const flick = v > 0.6 && dy > 24 && ev.timeStamp - t < 80;
    const close = ev.type === 'pointerup' && (dy > 90 || flick);
    const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (calm) {
      if (close) closeSheet();
      return;
    }
    el.sheet.animate(
      [{ transform: `translateY(${dy}px)` }, { transform: close ? 'translateY(100%)' : 'none' }],
      { duration: close ? 160 : 220, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)', fill: close && shellKind() ? 'forwards' : 'none' },
    );
    if (close) setTimeout(closeSheet, 150); // 不等动画回调：页面在后台时动画会停住
  };
  head.addEventListener('pointerup', end);
  head.addEventListener('pointercancel', end);
}

// 返回键：有结果时 → 回到输入（原文框展开、按钮回来）；输入时 → 关闭
window.lhBack = () => {
  if (isResult()) setResultMode(false);
  else closeSheet();
  return 'handled';
};

// ───────────────────────── 输入 ⇄ 结果（同一个画面） ─────────────────────────

const isResult = () => document.body.classList.contains('has-result');

// 半屏固定约两行，不读取正在过渡的窗口高度；全屏按原来的比例计算
function compactHeight() {
  if (document.documentElement.classList.contains('half')) return 75;
  const H = el.sheet.clientHeight;
  const ta = el.src;
  const keep = ta.style.cssText;
  ta.style.flex = 'none';
  ta.style.height = '0px';
  const textH = ta.scrollHeight; // 文字实际需要的高度
  ta.style.cssText = keep;
  const foot = el.srcCard.querySelector('.src-foot').offsetHeight;
  return Math.round(Math.min(Math.max(textH + foot, H * 0.34, 170), H * 0.46));
}

/** 切换「输入」和「结果」：原文框用动画缩小 / 展开，下面的按钮和结果卡片互换 */
function setResultMode(on) {
  if (isResult() === on) {
    if (on) el.title.textContent = state.title;
    return;
  }
  const card = el.srcCard;
  const from = card.getBoundingClientRect().height;
  for (const a of card.getAnimations?.() ?? []) a.cancel(); // 上一次的动画还没完就直接结束它
  document.body.classList.toggle('has-result', on);
  el.title.textContent = on ? state.title : 'lang-helper';
  let to;
  if (on) {
    to = compactHeight();
    card.style.height = `${to}px`;
  } else {
    card.style.height = ''; // 回到「占满中间」
    to = card.getBoundingClientRect().height;
    cancel();
    renderChoose();
  }
  if (Math.abs(from - to) > 1 && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    // 动画期间不让它被 flex 撑满，只看 height
    card.animate(
      [
        { height: `${from}px`, flexGrow: 0, flexShrink: 0 },
        { height: `${to}px`, flexGrow: 0, flexShrink: 0 },
      ],
      { duration: 280, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' },
    );
  }
}

// 回车 = 翻译（Shift+Enter 换行，给外接键盘用）。
// 手机输入法的回车有的会发 keydown(Enter)，有的只发 beforeinput(insertLineBreak)，两种都接住；
// 拼音输入中按回车是「上屏字母」，不算。
function bindEnter() {
  let allowBreak = false;
  el.src.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter') return;
    if (ev.shiftKey) {
      allowBreak = true;
      return;
    }
    if (ev.isComposing || ev.keyCode === 229) return;
    ev.preventDefault();
    run('translate');
  });
  el.src.addEventListener('beforeinput', (ev) => {
    if (ev.inputType !== 'insertLineBreak' && ev.inputType !== 'insertParagraph') return;
    if (allowBreak) {
      allowBreak = false;
      return;
    }
    if (ev.isComposing) return;
    ev.preventDefault();
    run('translate');
  });
}

// ───────────────────────── ① 输入：目标语言 ─────────────────────────

function renderChoose() {
  const text = el.src.value.trim();
  const src = text ? srcOf(text) : state.lastSrc;
  el.src.lang = langAttr(src);
  el.detect.querySelector('span').textContent = text ? LANG[src] : '自动';
  el.detect.classList.toggle('switchable', isAmbiguousHan(text));

  // 目标语言：两个候选都显示出来，点选（会记住选的是首选还是备选）
  const alt = getSettings().popupAlt;
  const tgts = targetsFor(src, 'translate');
  el.targets.replaceChildren(make('span', null, '译成'));
  tgts.forEach((t, i) => {
    const b = make('button', 'tgt', LANG[t]);
    b.type = 'button';
    b.setAttribute('aria-pressed', String((i === 1) === !!alt));
    b.addEventListener('click', () => {
      saveSettings({ popupAlt: i === 1 });
      renderChoose();
    });
    el.targets.append(b);
  });
}

// ───────────────────────── ② 执行 ─────────────────────────

function cancel() {
  state.ctrl?.abort();
  state.ctrl = null;
  state.lazy = null;
}

function run(mode) {
  const text = el.src.value.trim();
  if (!text) {
    el.src.focus();
    toast('先输入文字');
    return;
  }
  el.src.blur();
  cancel();
  const ctrl = new AbortController();
  state.ctrl = ctrl;
  state.result = { yandex: '', google: '', deepseek: '' };

  const s = getSettings();
  const src = srcOf(text);
  state.lastSrc = src;
  const tgts = targetsFor(src, mode);
  const tgt = tgts[s.popupAlt && tgts.length > 1 ? 1 : 0];

  state.title =
    mode === 'translate'
      ? `翻译 · ${LANG[src]} → ${LANG[tgt]}`
      : src === tgt
        ? `润色 · ${LANG[src]}`
        : `润色 · ${LANG[src]} → ${LANG[tgt]}`;
  el.results.replaceChildren();
  el.results.scrollTop = 0;
  setResultMode(true);

  if (mode === 'translate') {
    // 卡片从上往下排，顺序就是创建顺序：Yandex → Google → DeepSeek（越快的越靠上，
    // DeepSeek 边出字边变高也不会把上面已经出来的结果挤动）
    const machine = [];
    if (s.yandex) machine.push(runMachine('yandex', text, src, tgt, ctrl.signal));
    if (s.google) machine.push(runMachine('google', text, src, tgt, ctrl.signal));
    const ds = makeCard('deepseek');
    if ((s.yandex || s.google) && looksLikeTerm(text, src)) {
      // 像一个词：DeepSeek 先收起来，点它才去查询（省钱）
      ds.root.classList.add('lazy');
      ds.out.classList.remove('loading');
      ds.out.classList.add('muted');
      ds.out.textContent = '点这里用 DeepSeek 查询';
      const lazy = {
        root: ds.root,
        start: () => {
          ds.root.classList.remove('lazy');
          ds.out.classList.remove('muted');
          ds.out.classList.add('loading');
          ds.out.textContent = '';
          runDeepSeek(ds, text, src, tgt, mode, ctrl.signal);
        },
      };
      state.lazy = lazy;
      ds.root.addEventListener('click', startLazy);
      // 机翻都出来了、也没点 DeepSeek：把这个词记进历史（DeepSeek 的结果会另外记）
      Promise.allSettled(machine).then(() => {
        if (state.lazy !== lazy) return;
        store
          .putLookup({ device: s.device, from: 'android', src, tgt, text, results: state.result })
          .catch(() => {});
      });
    } else {
      runDeepSeek(ds, text, src, tgt, mode, ctrl.signal);
    }
  } else {
    runDeepSeek(makeCard('deepseek', true), text, src, tgt, mode, ctrl.signal);
  }
}

const SVC = {
  yandex: { name: 'Yandex', logo: 'Y', translate: yandexTranslate },
  google: { name: 'Google', logo: 'G', translate: googleTranslate },
  deepseek: { name: 'DeepSeek', logo: 'D' },
};

// single：只有这一张卡（润色），不显示服务名那一行
function makeCard(svc, single = false) {
  const root = make('article', single ? 'res-card single' : 'res-card');
  root.dataset.svc = svc;
  const head = make('div', 'res-head');
  const name = make('span', 'res-name');
  name.append(make('span', `logo ${svc}`, SVC[svc].logo), SVC[svc].name);
  const time = make(single ? 'div' : 'span', single ? 'res-time' : null);
  head.append(name, make('span', 'spacer'));
  if (!single) head.append(time);
  const body = make('div', 'res-body');
  const out = make('div', 'res-out loading');
  body.append(out);
  const foot = make('div', 'res-foot');
  foot.hidden = true;
  if (single) root.append(foot, body, time);
  else root.append(head, foot, body);
  el.results.append(root);
  return { root, body, out, foot, time };
}

// 卡片标题下：［改动］……［复制］［替换］；生成中先占位并禁用
function addActions(c, svc, extra = [], pending = false) {
  c.foot.replaceChildren(...extra, make('span', 'spacer'));
  const copy = actButton(ICON.copy, '复制');
  copy.disabled = pending;
  copy.addEventListener('click', async () => toast((await copyText(state.result[svc])) ? '已复制' : '复制失败'));
  c.foot.append(copy);
  if (!state.readonly) {
    const rep = actButton(ICON.replace, '替换', 'act primary');
    rep.disabled = pending;
    rep.addEventListener('click', () => {
      if (shellKind()) sendToShell({ action: 'replace', text: state.result[svc] });
      else toast('（浏览器里测试：这里会替换原文）');
    });
    c.foot.append(rep);
  }
  c.foot.hidden = false;
}

// 免 key 的机器翻译（Yandex、Google）：一次出整段结果
async function runMachine(svc, text, src, tgt, signal, c = makeCard(svc)) {
  c.out.textContent = '';
  c.out.classList.remove('muted');
  c.out.classList.add('loading');
  addActions(c, svc, [], true);
  const t0 = performance.now();
  try {
    const r = await SVC[svc].translate(text, src, tgt, { signal });
    if (signal.aborted) return;
    state.result[svc] = r;
    c.out.textContent = r;
    c.out.lang = langAttr(tgt);
    c.time.textContent = `${((performance.now() - t0) / 1000).toFixed(1)} 秒`;
    addActions(c, svc);
  } catch (e) {
    if (signal.aborted) return;
    c.foot.hidden = true;
    c.out.classList.add('muted');
    c.out.textContent = e.message;
    addRetry(c, () => runMachine(svc, text, src, tgt, signal, c));
  } finally {
    c.out.classList.remove('loading');
  }
}

async function runDeepSeek(c, text, src, tgt, mode, signal) {
  const s = getSettings();
  c.body.querySelectorAll('.res-notes, .res-error').forEach((n) => n.remove());
  c.time.textContent = '';
  c.out.textContent = '';
  c.out.classList.remove('muted');
  c.out.classList.add('loading');
  c.out.lang = langAttr(tgt);
  const notes = make('ul', 'res-notes');
  notes.hidden = true;
  c.body.append(notes);

  if (!s.apiKey.trim()) {
    c.out.classList.remove('loading');
    c.out.classList.add('muted');
    c.out.textContent = '还没有设置 API key：点右上角的齿轮进入设置。';
    return;
  }
  addActions(c, 'deepseek', [], true);

  const showNotes = mode === 'polish';
  const m = MODES[tgt]; // 写日语 / 转中文 / 写英文 三套提示词正好对应目标语言
  const params = { text, notes: showNotes };
  if (tgt === 'ja') params.register = s.register;
  if (tgt === 'zh') params.kind = detectKind(text, src === 'en' ? 'en' : 'ja');
  const renderNotes = (lines) => {
    notes.replaceChildren(...lines.map((t) => make('li', null, t)));
    notes.hidden = !showNotes || lines.length === 0;
  };

  try {
    const r = await streamChat({
      messages: buildMessages(tgt, params),
      temperature: m.temperature,
      maxTokens: m.maxTokens,
      signal,
      onText: (full) => {
        if (signal.aborted) return;
        const p = splitOutput(full);
        c.out.classList.remove('loading');
        c.out.textContent = p.result;
        renderNotes(p.notes);
      },
    });
    if (signal.aborted) return;
    const p = splitOutput(r.text, true);
    state.result.deepseek = p.result;
    renderNotes(p.notes);
    c.time.textContent = `${(r.total / 1000).toFixed(1)} 秒`;

    // 润色（同一种语言）时标出改动
    const d = mode === 'polish' && m.diff && src === tgt ? diff(text, p.result) : null;
    const ops = d && d.similarity >= 0.3 ? d.ops : null;
    let showDiff = !!ops && s.showDiff;
    const paint = () => {
      if (showDiff) renderDiff(c.out, ops);
      else c.out.textContent = p.result;
    };
    paint();
    const extra = [];
    if (ops) {
      const t = actButton(ICON.diff, '改动');
      t.setAttribute('aria-pressed', String(showDiff));
      t.addEventListener('click', () => {
        showDiff = !showDiff;
        t.setAttribute('aria-pressed', String(showDiff));
        saveSettings({ showDiff });
        paint();
      });
      extra.push(t);
    }
    addActions(c, 'deepseek', extra);

    store
      .put({
        id: store.newId(),
        ts: Date.now(),
        device: s.device,
        mode: tgt,
        register: params.register ?? null,
        kind: params.kind ?? null,
        lang: src,
        input: text,
        output: p.result,
        notes: p.notes,
        model: s.model,
        promptVersion: PROMPT_VERSION,
        from: 'android',
        starred: false,
        reviewed: false,
        synced: false,
      })
      .catch(() => {});
  } catch (e) {
    if (signal.aborted) return;
    c.foot.hidden = true;
    c.out.classList.remove('loading');
    if (e.code === 'ABORTED') return;
    const err = make('div', 'res-error', '未完成：' + e.message + (e.detail ? `：${String(e.detail).slice(0, 120)}` : ''));
    c.body.append(err);
    c.foot.replaceChildren();
    if (c.out.textContent) {
      const copy = actButton(ICON.copy, '复制');
      copy.addEventListener('click', async () => toast((await copyText(c.out.textContent)) ? '已复制' : '复制失败'));
      c.foot.append(copy);
      c.foot.hidden = false;
    }
    addRetry(c, () => runDeepSeek(c, text, src, tgt, mode, signal));
  }
}

function addRetry(c, retry) {
  const button = make('button', 'act', '重试');
  button.type = 'button';
  button.addEventListener('click', retry);
  if (c.foot.hidden) c.foot.replaceChildren();
  c.foot.append(button);
  c.foot.hidden = false;
}

function startLazy() {
  if (!state.lazy) return;
  const go = state.lazy.start;
  state.lazy = null;
  go();
}

// ───────────────────────── 初始化 ─────────────────────────

/** 原文正好是宝可梦 / 招式 / 特性的名字时，Wiki 按钮显示「宝可梦」，点了直接查宝可梦 */
let pokeTimer;
let pokeSeq = 0;
let confirmedPoke = '';
function updateWikiLabel() {
  const text = el.src.value;
  const seq = ++pokeSeq;
  confirmedPoke = ''; // 按钮上的字等有结果再换，免得打字时一直闪
  clearTimeout(pokeTimer);
  pokeTimer = setTimeout(async () => {
    const matched = await isPokeName(text);
    if (seq !== pokeSeq || el.src.value !== text) return;
    confirmedPoke = matched ? text : '';
    $('wiki').querySelector('span').textContent = matched ? '宝可梦' : 'Wiki';
  }, 150);
}

/** Wiki 按钮：用原文去 wiki 速查（同一个窗口；那边的返回键 / ‹ 回到这里，原文还在） */
function openWiki() {
  const text = el.src.value.trim().slice(0, 200);
  sessionStorage.setItem('lh.wikiFrom', 'sheet');
  const src = confirmedPoke && confirmedPoke === el.src.value ? '&src=poke' : '';
  location.replace('wiki.html' + (text ? '#q=' + encodeURIComponent(text) + src : ''));
}

function init() {
  const init = readInitial();
  if (init.window === 'half') {
    document.documentElement.classList.add('half');
    bindDrag();
  }
  $('backdrop').addEventListener('click', closeSheet);
  state.readonly = init.readonly !== false;
  el.src.value = restoreDraft(init.text || '');
  updateWikiLabel();
  renderChoose();
  // 进设置 / 历史页之前（以及每次打字）记下草稿，回来时还在
  const keepDraft = () => saveDraft(init.text || '');
  el.src.addEventListener('input', keepDraft);
  window.addEventListener('pagehide', keepDraft);

  for (const b of document.querySelectorAll('[data-close]')) b.addEventListener('click', closeSheet);
  $('back').addEventListener('click', () => setResultMode(false));
  for (const b of document.querySelectorAll('[data-run]')) b.addEventListener('click', () => run(b.dataset.run));
  $('wiki').addEventListener('click', () => {
    keepDraft();
    openWiki();
  });
  // 有结果时点原文框 = 要改原文：原文框展开、按钮回来
  el.src.addEventListener('focus', () => setResultMode(false));
  el.src.addEventListener('click', () => setResultMode(false));
  el.src.addEventListener('input', () => {
    updateWikiLabel();
    state.srcOverride = null;
    renderChoose();
  });
  el.detect.addEventListener('click', () => {
    const text = el.src.value.trim();
    if (!isAmbiguousHan(text)) return;
    setResultMode(false);
    state.srcOverride = srcOf(text) === 'zh' ? 'ja' : 'zh';
    renderChoose();
  });
  $('clear').addEventListener('click', () => {
    setResultMode(false);
    el.src.value = '';
    updateWikiLabel();
    state.srcOverride = null;
    renderChoose();
    el.src.focus();
  });
  $('paste').addEventListener('click', async () => {
    setResultMode(false);
    try {
      const t = shellPaste() ?? (await navigator.clipboard.readText());
      if (t) {
        el.src.value = t;
        updateWikiLabel();
        renderChoose();
      }
    } catch {
      el.src.focus();
      toast('长按输入框粘贴');
    }
  });
  bindEnter();
  // 小窗改变大小、键盘收起等：缩小后的原文框高度跟着重算
  window.addEventListener('resize', () => {
    if (isResult()) el.srcCard.style.height = `${compactHeight()}px`;
  });

  // 从桌面图标打开（没有选中文字）：直接准备输入（安卓里还要让壳把键盘弹出来）
  if (!el.src.value) {
    setTimeout(() => {
      el.src.focus();
      shellKeyboard();
    }, 250);
  }
  // 测试用：sheet.html?text=...&run=translate|polish 打开就执行
  const autoRun = new URLSearchParams(location.search).get('run');
  if (el.src.value && (autoRun === 'translate' || autoRun === 'polish')) run(autoRun);
}

init();
