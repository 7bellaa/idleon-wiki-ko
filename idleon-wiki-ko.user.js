// ==UserScript==
// @name         IdleOn Wiki 한글 오버레이 (idleon.wiki KO)
// @namespace    https://github.com/7bellaa/idleon-wiki-ko
// @version      1.1.0
// @description  idleon.wiki(MediaWiki) 본문을 실시간 한글 번역해서 위에 얹습니다. DeepL(권장) 또는 Google 무료 번역. 클래스/스킬/탤런트 등 고유명사는 영어 그대로 유지. 문장 캐싱.
// @author       7bellaa
// @homepageURL  https://github.com/7bellaa/idleon-wiki-ko
// @downloadURL  https://raw.githubusercontent.com/7bellaa/idleon-wiki-ko/main/idleon-wiki-ko.user.js
// @updateURL    https://raw.githubusercontent.com/7bellaa/idleon-wiki-ko/main/idleon-wiki-ko.user.js
// @match        *://idleon.wiki/*
// @match        *://*.idleon.wiki/*
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @connect      translate.googleapis.com
// @connect      api-free.deepl.com
// @connect      api.deepl.com
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* =========================================================================
   * 설정
   * ========================================================================= */
  const CFG = {
    SL: 'en', TL: 'ko',
    AUTO_RUN: true,
    USE_WIKI_TITLES: true,
    GOOGLE_BATCH_CHARS: 1400,  // Google: \n\n 묶음 글자 예산
    DEEPL_MAX_TEXTS: 45,       // DeepL: 요청당 text 파라미터 수 (최대 50)
    DEEPL_BATCH_CHARS: 20000,  // DeepL: 요청당 글자 예산
    REQ_DELAY_MS: 120,
    CONTENT_SEL: '#mw-content-text .mw-parser-output',
    TITLE_SEL: '#firstHeading, .mw-first-heading',
  };

  // 엔진 결정: DeepL 키가 저장돼 있으면 DeepL, 아니면 Google 무료
  function deeplKey() { return (GM_getValue('deeplKey', '') || '').trim(); }
  function engineId() { return deeplKey() ? 'deepl' : 'google'; }

  /* =========================================================================
   * 영어로 유지할 고유명사 (curated)
   * ========================================================================= */
  const KEEP_EN_CURATED = [
    'AFK', 'afk', 'Active', 'active', 'Auto', 'Multikill', 'multikill', 'Multi-kill',
    'WIS', 'STR', 'AGI', 'LUK', 'HP', 'MP', 'DEF', 'EXP', 'XP', 'DR',
    'Beginner', 'Journeyman', 'Maestro', 'Voidwalker', 'Vman',
    'Warrior', 'Barbarian', 'Squire', 'Blood Berserker', 'Death Bringer',
    'Divine Knight', 'Royal Guardian',
    'Archer', 'Bowman', 'Hunter', 'Siege Breaker', 'Wind Walker',
    'Mage', 'Wizard', 'Shaman', 'Bubonic Conjuror', 'Elemental Sorcerer',
    'Arcane Cultist', 'Beast Master',
    'Mining', 'Smithing', 'Chopping', 'Fishing', 'Catching', 'Alchemy',
    'Construction', 'Trapping', 'Worship', 'Cooking', 'Lab', 'Gaming',
    'Breeding', 'Sailing', 'Divinity', 'Sneaking', 'Summoning', 'Farming',
    'Spelunking', 'Research', 'Minehead', 'Equinox',
    'Talent', 'Talents', 'Star Sign', 'Star Signs', 'Stamp', 'Stamps',
    'Statue', 'Statues', 'Card', 'Cards', 'Bubble', 'Bubbles', 'Vial', 'Vials',
    'Cog', 'Cogs', 'Salt', 'Prayer', 'Prayers', 'Obol', 'Obols', 'Gem', 'Gems',
    'Gem Shop', 'Merit Shop', 'Arcade', 'Post Office', 'Killroy',
    'Crystal Countdown', 'Crystal Monster', 'Plunderous Mobs',
    'Wraith Form', 'Tempest Form', 'Arcanist Form', '3D Printer', 'Deathnote',
    'Rare Drop', 'Drop Rate', 'Drop Chance',
  ];

  /* =========================================================================
   * 후처리(사용자 선호): 정확도->명중률, 피해(데미지 명사)->데미지 (회피동사 보호)
   * ========================================================================= */
  function postFix(s) {
    s = s.replace(/정확도/g, '명중률');
    s = s.replace(/피해(?=(을|를|가|이|는|은|와|과|의|에|도|로|만|,|\.|!|\?|\)|\s|$))/g, '데미지');
    return s;
  }

  /* =========================================================================
   * 유틸
   * ========================================================================= */
  const enc = encodeURIComponent;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  function xmlEsc(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  function xmlUnesc(s) { return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'); }

  // 문장 캐시 (엔진별 네임스페이스)
  let CACHE = {};
  try { CACHE = JSON.parse(GM_getValue('tcache', '{}')); } catch (e) { CACHE = {}; }
  let cacheDirty = false;
  function saveCacheSoon() {
    if (cacheDirty) return; cacheDirty = true;
    setTimeout(() => { try { GM_setValue('tcache', JSON.stringify(CACHE)); } catch (e) {} cacheDirty = false; }, 1500);
  }

  function gmRequest(opts) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest(Object.assign({
        timeout: 20000, onload: resolve,
        onerror: () => reject(new Error('neterr')), ontimeout: () => reject(new Error('timeout')),
      }, opts));
    });
  }

  /* =========================================================================
   * 고유명사 사전 + 보호
   * ========================================================================= */
  let KEEP_RE = null;
  function buildKeepRegex(terms) {
    const uniq = [...new Set(terms)].filter(Boolean)
      .sort((a, b) => b.length - a.length)
      .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    KEEP_RE = new RegExp('(?<![A-Za-z0-9])(' + uniq.join('|') + ')(?![A-Za-z0-9])', 'g');
  }

  // Google용: 고유명사 -> __N__ placeholder
  function protectPH(text) {
    const map = [];
    if (!KEEP_RE) return { key: text, map };
    KEEP_RE.lastIndex = 0;
    const key = text.replace(KEEP_RE, (m) => { const i = map.length; map.push(m); return `__${i}__`; });
    return { key, map };
  }
  function restorePH(text, map) {
    return text.replace(/__(\d+)__/g, (m, i) => (map[+i] !== undefined ? map[+i] : m));
  }

  // DeepL용: 고유명사 -> <x>term</x> (ignore_tags), 나머지는 XML 이스케이프
  function protectXML(text) {
    if (!KEEP_RE) return { key: xmlEsc(text) };
    let out = '', last = 0, m; KEEP_RE.lastIndex = 0;
    while ((m = KEEP_RE.exec(text))) {
      out += xmlEsc(text.slice(last, m.index)) + '<x>' + xmlEsc(m[0]) + '</x>';
      last = m.index + m[0].length;
    }
    out += xmlEsc(text.slice(last));
    return { key: out };
  }
  function stripXML(s) { return xmlUnesc(s.replace(/<\/?x>/g, '')); }

  /* =========================================================================
   * 엔진별 번역 (입력 keys[] -> 결과[] 동일 순서, 실패는 null)
   * ========================================================================= */
  // --- Google 무료 ---
  async function googleOne(text) {
    const url = 'https://translate.googleapis.com/translate_a/single'
      + `?client=gtx&sl=${CFG.SL}&tl=${CFG.TL}&dt=t&q=${enc(text)}`;
    const res = await gmRequest({ method: 'GET', url });
    if (res.status === 429) throw new Error('429');
    const data = JSON.parse(res.responseText);
    return data[0].map((seg) => seg[0]).join('');
  }
  async function googleBatch(keys) {
    const out = new Array(keys.length).fill(null);
    let i = 0;
    while (i < keys.length) {
      const group = []; let len = 0;
      while (i < keys.length && (len + keys[i].length + 2 <= CFG.GOOGLE_BATCH_CHARS || !group.length)) {
        group.push(i); len += keys[i].length + 2; i++;
      }
      const joined = group.map((gi) => keys[gi]).join('\n\n');
      let parts = null;
      try { parts = (await googleOne(joined)).split('\n\n'); }
      catch (e) { if (String(e.message).includes('429')) { await sleep(1500); try { parts = (await googleOne(joined)).split('\n\n'); } catch (e2) {} } }
      if (parts && parts.length === group.length) {
        group.forEach((gi, k) => { out[gi] = parts[k].trim(); });
      } else {
        for (const gi of group) { try { out[gi] = (await googleOne(keys[gi])).trim(); } catch (e) {} await sleep(CFG.REQ_DELAY_MS); }
      }
      await sleep(CFG.REQ_DELAY_MS);
    }
    return out;
  }

  // --- DeepL ---
  async function deeplReq(texts) {
    const key = deeplKey();
    const host = key.endsWith(':fx') ? 'https://api-free.deepl.com' : 'https://api.deepl.com';
    const body = ['source_lang=EN', 'target_lang=KO', 'tag_handling=xml', 'ignore_tags=x', 'outline_detection=0'];
    texts.forEach((t) => body.push('text=' + enc(t)));
    const res = await gmRequest({
      method: 'POST', url: host + '/v2/translate',
      headers: { 'Authorization': 'DeepL-Auth-Key ' + key, 'Content-Type': 'application/x-www-form-urlencoded' },
      data: body.join('&'),
    });
    if (res.status === 403) throw new Error('DeepL 키 오류(403)');
    if (res.status === 456) throw new Error('DeepL 무료 한도 초과(456)');
    if (res.status !== 200) throw new Error('DeepL HTTP ' + res.status);
    return JSON.parse(res.responseText).translations.map((t) => t.text);
  }
  async function deeplBatch(keys) {
    const out = new Array(keys.length).fill(null);
    let i = 0, fatal = null;
    while (i < keys.length && !fatal) {
      const group = []; let len = 0;
      while (i < keys.length && group.length < CFG.DEEPL_MAX_TEXTS
        && (len + keys[i].length <= CFG.DEEPL_BATCH_CHARS || !group.length)) {
        group.push(i); len += keys[i].length; i++;
      }
      try {
        const tr = await deeplReq(group.map((gi) => keys[gi]));
        group.forEach((gi, k) => { out[gi] = tr[k]; });
      } catch (e) {
        fatal = e.message; // 키/한도 오류면 중단
      }
      await sleep(CFG.REQ_DELAY_MS);
    }
    if (fatal) throw new Error(fatal);
    return out;
  }

  /* =========================================================================
   * 위키 문서 제목 사전
   * ========================================================================= */
  async function loadWikiTitles() {
    if (!CFG.USE_WIKI_TITLES) return [];
    const cached = GM_getValue('wikiTitles', null), ts = GM_getValue('wikiTitlesTs', 0);
    if (cached && (Date.now() - ts) < 7 * 864e5) { try { return JSON.parse(cached); } catch (e) {} }
    const titles = []; let cont = '';
    try {
      for (let guard = 0; guard < 30; guard++) {
        const url = location.origin + '/api.php?action=query&list=allpages&apnamespace=0&aplimit=500&format=json'
          + (cont ? `&apcontinue=${enc(cont)}` : '');
        const res = await gmRequest({ method: 'GET', url });
        const d = JSON.parse(res.responseText);
        (d.query.allpages || []).forEach((p) => titles.push(p.title));
        if (d.continue && d.continue.apcontinue) cont = d.continue.apcontinue; else break;
      }
      GM_setValue('wikiTitles', JSON.stringify(titles)); GM_setValue('wikiTitlesTs', Date.now());
    } catch (e) {}
    return titles;
  }
  const TITLE_DENY = new Set(['Damage', 'Accuracy', 'Defence', 'Defense', 'Health', 'Speed', 'Power',
    'Efficiency', 'Experience', 'Drop', 'Quest', 'Quests', 'Build', 'Builds', 'Guide', 'Class',
    'Classes', 'Skill', 'Skills', 'Boss', 'Money', 'Shop', 'Map', 'Maps', 'Item', 'Items', 'Pet',
    'Pets', 'Recipe', 'Recipes']);
  function filterTitles(titles) {
    return titles.filter((t) => t.length >= 3 && t.length <= 40 && !/[:#/]/.test(t)
      && !TITLE_DENY.has(t) && !/^\d+$/.test(t));
  }

  /* =========================================================================
   * 텍스트 노드 수집
   * ========================================================================= */
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'CODE', 'PRE', 'KBD', 'TEXTAREA', 'NOSCRIPT', 'SAMP']);
  const original = new Map();
  function shouldSkip(node) {
    let el = node.parentElement;
    while (el) {
      if (SKIP_TAGS.has(el.tagName)) return true;
      if (el.classList && (el.classList.contains('no-translate') || el.classList.contains('mw-editsection') || el.classList.contains('mw-jump-link'))) return true;
      if (el.getAttribute && el.getAttribute('translate') === 'no') return true;
      el = el.parentElement;
    }
    return false;
  }
  function meaningful(text) {
    const t = text.trim();
    if (t.length < 2) return false;
    if (/[가-힣]/.test(t)) return false;
    if (!/[A-Za-z]/.test(t)) return false;
    if (/^[A-Z0-9 ./%+\-:,()]+$/.test(t) && t.length <= 6) return false;
    return true;
  }
  function collectNodes(root) {
    const out = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (meaningful(n.nodeValue) && !shouldSkip(n)) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT,
    });
    let n; while ((n = walker.nextNode())) out.push(n);
    return out;
  }

  /* =========================================================================
   * 번역 실행
   * ========================================================================= */
  let translating = false, translated = false;

  async function translatePage() {
    if (translating) return;
    translating = true;
    const eng = engineId();
    setStatus(`번역 준비 중… (${eng === 'deepl' ? 'DeepL' : 'Google'})`);

    const titles = filterTitles(await loadWikiTitles());
    buildKeepRegex([...KEEP_EN_CURATED, ...titles]);

    const roots = [];
    document.querySelectorAll(CFG.CONTENT_SEL).forEach((e) => roots.push(e));
    document.querySelectorAll(CFG.TITLE_SEL).forEach((e) => roots.push(e));
    if (!roots.length) { setStatus('본문을 찾지 못함', true); translating = false; return; }

    let nodes = [];
    roots.forEach((r) => { nodes = nodes.concat(collectNodes(r)); });

    const protect = eng === 'deepl' ? protectXML : protectPH;
    const work = nodes.map((node) => {
      if (!original.has(node)) original.set(node, node.nodeValue);
      const src = original.get(node).replace(/\s+/g, ' ').trim();
      const p = protect(src);
      return { node, key: p.key, map: p.map, ck: eng + '|' + p.key };
    });

    // 캐시 미스만 추려서 엔진 번역
    const missIdx = [], missKeys = [];
    work.forEach((w, i) => { if (CACHE[w.ck] === undefined) { missIdx.push(i); missKeys.push(w.key); } });

    if (missKeys.length) {
      try {
        let res;
        // 진행 표시를 위해 청크 단위로 (엔진 함수가 내부 청크하지만 카운터용으로 분할)
        const batchFn = eng === 'deepl' ? deeplBatch : googleBatch;
        const CHUNK = eng === 'deepl' ? CFG.DEEPL_MAX_TEXTS : 30;
        res = new Array(missKeys.length);
        for (let s = 0; s < missKeys.length; s += CHUNK) {
          const slice = missKeys.slice(s, s + CHUNK);
          const r = await batchFn(slice);
          for (let k = 0; k < r.length; k++) res[s + k] = r[k];
          setStatus(`번역 중… ${Math.min(s + CHUNK, missKeys.length)}/${missKeys.length} (${eng === 'deepl' ? 'DeepL' : 'Google'})`);
        }
        missIdx.forEach((wi, k) => { CACHE[work[wi].ck] = res[k]; });
        saveCacheSoon();
      } catch (e) {
        setStatus('오류: ' + e.message, true);
        translating = false;
        return;
      }
    }

    const finalize = eng === 'deepl'
      ? (tr) => postFix(stripXML(tr))
      : (tr, w) => postFix(restorePH(tr, w.map));
    for (const w of work) {
      const tr = CACHE[w.ck];
      if (tr) w.node.nodeValue = finalize(tr, w);
    }
    saveCacheSoon();
    translated = true;
    setStatus((eng === 'deepl' ? 'DeepL ✓' : 'Google ✓'), false, true);
    translating = false;
  }

  function showOriginal() {
    for (const [node, txt] of original) node.nodeValue = txt;
    translated = false; setStatus('EN', false, true);
  }

  /* =========================================================================
   * UI
   * ========================================================================= */
  let btn, statusEl;
  function buildUI() {
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:99999;font:600 13px/1.2 system-ui,sans-serif;display:flex;gap:8px;align-items:center;';
    statusEl = document.createElement('span');
    statusEl.style.cssText = 'background:#222;color:#eee;padding:6px 10px;border-radius:8px;box-shadow:0 2px 8px rgba(0,0,0,.3);max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    btn = document.createElement('button');
    btn.style.cssText = 'background:#5b3fd9;color:#fff;border:0;padding:8px 14px;border-radius:8px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.3);';
    btn.textContent = '한글로';
    btn.onclick = () => {
      if (translating) return;
      if (translated) { GM_setValue('autorun', false); showOriginal(); btn.textContent = '한글로'; }
      else { GM_setValue('autorun', true); translatePage().then(() => { btn.textContent = '원문(EN)'; }); }
    };
    box.appendChild(statusEl); box.appendChild(btn);
    document.body.appendChild(box);
    setStatus(engineId() === 'deepl' ? 'DeepL 준비됨' : 'Google(무료) · DeepL 키 입력 권장');
  }
  function setStatus(msg, isErr, brief) {
    if (!statusEl) return;
    statusEl.textContent = msg; statusEl.style.opacity = '1';
    statusEl.style.background = isErr ? '#a33' : '#222';
    if (brief) setTimeout(() => { if (statusEl) { statusEl.style.transition = 'opacity .6s'; statusEl.style.opacity = '0'; } }, 1400);
  }

  /* =========================================================================
   * 메뉴
   * ========================================================================= */
  GM_registerMenuCommand('DeepL API 키 입력/변경', () => {
    const cur = deeplKey();
    const v = prompt('DeepL API 키를 입력하세요 (무료 키는 끝이 :fx). 비우면 Google 무료로 돌아갑니다.', cur);
    if (v !== null) { GM_setValue('deeplKey', v.trim()); alert('저장됨. 페이지를 새로고침하면 적용됩니다.\n엔진: ' + (v.trim() ? 'DeepL' : 'Google')); }
  });
  GM_registerMenuCommand('이 페이지 번역', () => translatePage().then(() => btn && (btn.textContent = '원문(EN)')));
  GM_registerMenuCommand('원문(EN) 보기', showOriginal);
  GM_registerMenuCommand('번역 캐시 비우기', () => { CACHE = {}; GM_setValue('tcache', '{}'); alert('번역 캐시를 비웠습니다.'); });
  GM_registerMenuCommand('위키 제목 사전 갱신', () => { GM_setValue('wikiTitlesTs', 0); alert('다음 번역 시 위키 문서 제목 사전을 새로 받습니다.'); });

  /* =========================================================================
   * 시작
   * ========================================================================= */
  buildUI();
  if (GM_getValue('autorun', CFG.AUTO_RUN)) { btn.textContent = '원문(EN)'; translatePage(); }
})();
