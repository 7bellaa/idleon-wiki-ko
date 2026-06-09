// ==UserScript==
// @name         IdleOn Wiki 한글 오버레이 (idleon.wiki KO)
// @namespace    https://github.com/7bellaa/idleon-guide-kr
// @version      1.0.1
// @description  idleon.wiki(MediaWiki) 본문을 실시간 한글 번역해서 위에 얹습니다. 클래스/스킬/탤런트 등 고유명사는 영어 그대로 유지. 페이지 텍스트를 문장 단위로 캐싱.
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
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* =========================================================================
   * 설정
   * ========================================================================= */
  const CFG = {
    SL: 'en',                 // 원문 언어
    TL: 'ko',                 // 번역 언어
    AUTO_RUN: true,           // 페이지 로드 시 자동 번역 (토글로 끄면 기억됨)
    USE_WIKI_TITLES: true,    // 위키의 모든 문서 제목을 '영어 유지' 고유명사 사전으로 사용
    BATCH_CHARS: 1400,        // 한 번에 보낼 최대 글자수 (노드 묶음)
    REQ_DELAY_MS: 120,        // 요청 사이 지연 (레이트리밋 완화)
    CONTENT_SEL: '#mw-content-text .mw-parser-output',
    TITLE_SEL: '#firstHeading, .mw-first-heading',
  };

  /* =========================================================================
   * 영어로 유지할 고유명사 (curated) — 단어 경계로 매칭, 긴 것 우선
   * 일반 스탯어(Damage/Accuracy 등)는 한글로 번역되게 두고, 아래는 "이름"만.
   * ========================================================================= */
  const KEEP_EN_CURATED = [
    // 플레이 스타일/약어 (term of art) — 본문에 자주 나오는 소문자형도 포함
    'AFK', 'afk', 'Active', 'active', 'Auto', 'Multikill', 'multikill', 'Multi-kill',
    'WIS', 'STR', 'AGI', 'LUK', 'HP', 'MP', 'DEF', 'EXP', 'XP', 'DR',
    // 클래스/서브클래스
    'Beginner', 'Journeyman', 'Maestro', 'Voidwalker', 'Vman',
    'Warrior', 'Barbarian', 'Squire', 'Blood Berserker', 'Death Bringer',
    'Divine Knight', 'Royal Guardian',
    'Archer', 'Bowman', 'Hunter', 'Siege Breaker', 'Wind Walker',
    'Mage', 'Wizard', 'Shaman', 'Bubonic Conjuror', 'Elemental Sorcerer',
    'Arcane Cultist', 'Beast Master',
    // 스킬/시스템 (이름)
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
   * 후처리: 사용자 선호 용어 (MT 결과를 한 번 더 다듬음)
   * - '정확도' -> '명중률'
   * - '피해'(데미지 명사) -> '데미지'  단, 회피 동사 '피해야/피해서/피했/피하' 는 보호
   * ========================================================================= */
  function postFix(s) {
    s = s.replace(/정확도/g, '명중률');
    // '피해' 뒤에 목적격/주격/부사격 조사·구두점·공백·끝 이 오면 데미지(명사)로 판단
    s = s.replace(/피해(?=(을|를|가|이|는|은|와|과|의|에|도|로|만|,|\.|!|\?|\)|\s|$))/g, '데미지');
    return s;
  }

  /* =========================================================================
   * 유틸
   * ========================================================================= */
  const enc = encodeURIComponent;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  function hash(str) {
    let h = 5381;
    for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
    return 'k' + (h >>> 0).toString(36);
  }

  // 문장 캐시 (보호된 원문 -> 번역결과(placeholder 포함))
  let CACHE = {};
  try { CACHE = JSON.parse(GM_getValue('tcache', '{}')); } catch (e) { CACHE = {}; }
  let cacheDirty = false;
  function saveCacheSoon() {
    if (cacheDirty) return;
    cacheDirty = true;
    setTimeout(() => {
      try { GM_setValue('tcache', JSON.stringify(CACHE)); } catch (e) {}
      cacheDirty = false;
    }, 1500);
  }

  /* =========================================================================
   * Google 무료 번역 호출
   * ========================================================================= */
  function gtx(text) {
    return new Promise((resolve, reject) => {
      const url = 'https://translate.googleapis.com/translate_a/single'
        + `?client=gtx&sl=${CFG.SL}&tl=${CFG.TL}&dt=t&q=${enc(text)}`;
      GM_xmlhttpRequest({
        method: 'GET', url, timeout: 20000,
        onload: (res) => {
          if (res.status === 429) return reject(new Error('429'));
          try {
            const data = JSON.parse(res.responseText);
            resolve(data[0].map((seg) => seg[0]).join(''));
          } catch (e) { reject(e); }
        },
        onerror: () => reject(new Error('neterr')),
        ontimeout: () => reject(new Error('timeout')),
      });
    });
  }

  // 레이트리밋 시 1회 백오프 후 재시도
  async function translateRaw(text) {
    try { return await gtx(text); }
    catch (e) {
      if (String(e.message).includes('429')) { await sleep(1500); return gtx(text); }
      throw e;
    }
  }

  /* =========================================================================
   * 고유명사 사전 + 보호/복원
   * ========================================================================= */
  let KEEP_RE = null;
  function buildKeepRegex(terms) {
    // 긴 것 우선, 중복 제거, 정규식 이스케이프
    const uniq = [...new Set(terms)].filter(Boolean)
      .sort((a, b) => b.length - a.length)
      .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    // 영문 단어는 경계 적용. (멀티워드/숫자 포함도 안전하게 처리)
    KEEP_RE = new RegExp('(?<![A-Za-z0-9])(' + uniq.join('|') + ')(?![A-Za-z0-9])', 'g');
  }

  // 텍스트의 고유명사를 placeholder로 치환, 매핑 반환
  function protect(text) {
    const map = [];
    if (!KEEP_RE) return { t: text, map };
    KEEP_RE.lastIndex = 0;
    const t = text.replace(KEEP_RE, (m) => {
      const i = map.length; map.push(m); return `__${i}__`;
    });
    return { t, map };
  }
  function restore(text, map) {
    return text.replace(/__(\d+)__/g, (m, i) => (map[+i] !== undefined ? map[+i] : m));
  }

  async function loadWikiTitles() {
    if (!CFG.USE_WIKI_TITLES) return [];
    const cached = GM_getValue('wikiTitles', null);
    const ts = GM_getValue('wikiTitlesTs', 0);
    if (cached && (Date.now() - ts) < 7 * 864e5) {
      try { return JSON.parse(cached); } catch (e) {}
    }
    // 메인 네임스페이스 모든 문서 제목 수집 (paginated)
    const titles = [];
    let cont = '';
    try {
      for (let guard = 0; guard < 30; guard++) {
        const url = '/api.php?action=query&list=allpages&apnamespace=0&aplimit=500&format=json'
          + (cont ? `&apcontinue=${enc(cont)}` : '');
        const res = await new Promise((rs, rj) => GM_xmlhttpRequest({
          method: 'GET', url: location.origin + url, timeout: 20000,
          onload: rs, onerror: rj, ontimeout: rj,
        }));
        const d = JSON.parse(res.responseText);
        (d.query.allpages || []).forEach((p) => titles.push(p.title));
        if (d.continue && d.continue.apcontinue) cont = d.continue.apcontinue; else break;
      }
      GM_setValue('wikiTitles', JSON.stringify(titles));
      GM_setValue('wikiTitlesTs', Date.now());
    } catch (e) { /* 실패 시 curated 만 사용 */ }
    return titles;
  }

  // 위키 제목 중 '번역하면 안 되는 고유명사'만 골라냄 (너무 흔한 단어 제외)
  const TITLE_DENY = new Set([
    'Damage', 'Accuracy', 'Defence', 'Defense', 'Health', 'Speed', 'Power',
    'Efficiency', 'Experience', 'Drop', 'Quest', 'Quests', 'Build', 'Builds',
    'Guide', 'Class', 'Classes', 'Skill', 'Skills', 'Boss', 'Money', 'Shop',
    'Map', 'Maps', 'Item', 'Items', 'Pet', 'Pets', 'Recipe', 'Recipes',
  ]);
  function filterTitles(titles) {
    return titles.filter((t) => {
      if (t.length < 3 || t.length > 40) return false;
      if (/[:#/]/.test(t)) return false;          // 네임스페이스/서브페이지 제외
      if (TITLE_DENY.has(t)) return false;
      if (/^\d+$/.test(t)) return false;
      return true;
    });
  }

  /* =========================================================================
   * 텍스트 노드 수집
   * ========================================================================= */
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'CODE', 'PRE', 'KBD', 'TEXTAREA', 'NOSCRIPT', 'SAMP']);
  const original = new Map(); // node -> 원문 텍스트

  function shouldSkip(node) {
    let el = node.parentElement;
    while (el) {
      if (SKIP_TAGS.has(el.tagName)) return true;
      if (el.classList && (el.classList.contains('no-translate')
        || el.classList.contains('mw-editsection')
        || el.classList.contains('mw-jump-link'))) return true;
      if (el.getAttribute && el.getAttribute('translate') === 'no') return true;
      el = el.parentElement;
    }
    return false;
  }
  function meaningful(text) {
    const t = text.trim();
    if (t.length < 2) return false;
    // 한글 이미 있음 -> 스킵 / 숫자·기호·영문약어만 -> 스킵
    if (/[가-힣]/.test(t)) return false;
    if (!/[A-Za-z]/.test(t)) return false;
    if (/^[A-Z0-9 ./%+\-:,()]+$/.test(t) && t.length <= 6) return false;
    return true;
  }

  function collectNodes(root) {
    const out = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (meaningful(n.nodeValue) && !shouldSkip(n))
        ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT,
    });
    let n; while ((n = walker.nextNode())) out.push(n);
    return out;
  }

  /* =========================================================================
   * 번역 실행
   * ========================================================================= */
  let translating = false;
  let translated = false;

  async function translatePage() {
    if (translating) return;
    translating = true;
    setStatus('번역 준비 중…');

    // 고유명사 사전 구성
    const titles = filterTitles(await loadWikiTitles());
    buildKeepRegex([...KEEP_EN_CURATED, ...titles]);

    const roots = [];
    document.querySelectorAll(CFG.CONTENT_SEL).forEach((e) => roots.push(e));
    document.querySelectorAll(CFG.TITLE_SEL).forEach((e) => roots.push(e));
    if (!roots.length) { setStatus('본문을 찾지 못함', true); translating = false; return; }

    let nodes = [];
    roots.forEach((r) => { nodes = nodes.concat(collectNodes(r)); });

    // 노드별 보호 처리 + 작업목록 구성
    const work = nodes.map((node) => {
      if (!original.has(node)) original.set(node, node.nodeValue);
      const src = original.get(node);
      const { t, map } = protect(src.replace(/\s+/g, ' ').trim());
      return { node, src, key: t, map };
    });

    // 캐시 미스만 모아서 배치 번역
    const misses = [];
    for (const w of work) if (CACHE[w.key] === undefined) misses.push(w);

    let done = 0;
    const batches = [];
    let cur = [], curLen = 0;
    for (const w of misses) {
      if (curLen + w.key.length + 2 > CFG.BATCH_CHARS && cur.length) { batches.push(cur); cur = []; curLen = 0; }
      cur.push(w); curLen += w.key.length + 2;
    }
    if (cur.length) batches.push(cur);

    for (let bi = 0; bi < batches.length; bi++) {
      const batch = batches[bi];
      const joined = batch.map((w) => w.key).join('\n\n');
      let outParts;
      try {
        const res = await translateRaw(joined);
        outParts = res.split('\n\n');
      } catch (e) { outParts = null; }

      if (outParts && outParts.length === batch.length) {
        batch.forEach((w, i) => { CACHE[w.key] = outParts[i].trim(); });
      } else {
        // 분할 실패 -> 노드별 개별 번역 폴백
        for (const w of batch) {
          try { CACHE[w.key] = (await translateRaw(w.key)).trim(); }
          catch (e) { CACHE[w.key] = null; }
          await sleep(CFG.REQ_DELAY_MS);
        }
      }
      done += batch.length;
      setStatus(`번역 중… ${Math.min(done, misses.length)}/${misses.length}`);
      saveCacheSoon();
      await sleep(CFG.REQ_DELAY_MS);
    }

    // 적용
    for (const w of work) {
      const tr = CACHE[w.key];
      if (tr) w.node.nodeValue = postFix(restore(tr, w.map));
    }
    saveCacheSoon();
    translated = true;
    setStatus('한글', false, true);
    translating = false;
  }

  function showOriginal() {
    for (const [node, txt] of original) node.nodeValue = txt;
    translated = false;
    setStatus('EN', false, true);
  }

  /* =========================================================================
   * UI (토글 버튼 + 상태)
   * ========================================================================= */
  let btn, statusEl;
  function buildUI() {
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:99999;'
      + 'font:600 13px/1.2 system-ui,sans-serif;display:flex;gap:8px;align-items:center;';
    statusEl = document.createElement('span');
    statusEl.style.cssText = 'background:#222;color:#eee;padding:6px 10px;border-radius:8px;'
      + 'box-shadow:0 2px 8px rgba(0,0,0,.3);max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    btn = document.createElement('button');
    btn.style.cssText = 'background:#5b3fd9;color:#fff;border:0;padding:8px 14px;border-radius:8px;'
      + 'cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.3);';
    btn.textContent = '한글로';
    btn.onclick = () => {
      if (translating) return;
      if (translated) { GM_setValue('autorun', false); showOriginal(); btn.textContent = '한글로'; }
      else { GM_setValue('autorun', true); translatePage().then(() => { btn.textContent = '원문(EN)'; }); }
    };
    box.appendChild(statusEl); box.appendChild(btn);
    document.body.appendChild(box);
    setStatus('대기');
  }
  function setStatus(msg, isErr, brief) {
    if (!statusEl) return;
    statusEl.textContent = msg;
    statusEl.style.background = isErr ? '#a33' : '#222';
    if (brief) setTimeout(() => { if (statusEl) statusEl.style.opacity = '0.0'; statusEl && (statusEl.style.transition = 'opacity .6s'); }, 1200);
    else if (statusEl) statusEl.style.opacity = '1';
  }

  /* =========================================================================
   * 메뉴 명령
   * ========================================================================= */
  GM_registerMenuCommand('이 페이지 한글 번역', () => translatePage().then(() => btn && (btn.textContent = '원문(EN)')));
  GM_registerMenuCommand('원문(EN) 보기', showOriginal);
  GM_registerMenuCommand('번역 캐시 비우기', () => { CACHE = {}; GM_setValue('tcache', '{}'); alert('번역 캐시를 비웠습니다.'); });
  GM_registerMenuCommand('위키 제목 사전 갱신', () => { GM_setValue('wikiTitlesTs', 0); alert('다음 번역 시 위키 문서 제목 사전을 새로 받습니다.'); });

  /* =========================================================================
   * 시작
   * ========================================================================= */
  buildUI();
  const autorun = GM_getValue('autorun', CFG.AUTO_RUN);
  if (autorun) {
    btn.textContent = '원문(EN)';
    translatePage();
  }
})();
