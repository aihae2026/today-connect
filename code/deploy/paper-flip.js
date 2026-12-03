/*!
 * paper-flip.js — 종이 넘김 엔진 (의존성 없음)
 *
 *   한 쪽 모드(single) : 한 번에 한 쪽만. 책등 왼쪽으로 넘어간 종이는 잘려 사라진다.
 *   펼침 모드(spread)  : 한 장의 앞뒤가 서로 다른 쪽. 두 쪽이 함께 보인다.
 *
 * 넘어가는 장은 세로로 N칸 나뉘어 칸마다 다른 각도로 서고, 칸마다 빛을 따로 받는다.
 * 정지한 장은 평면 한 장이라 성능 부담이 없다.
 *
 * ── 쓰는 법 ──────────────────────────────────────────────
 *   <div id="note" style="position:relative;width:900px;height:640px"></div>
 *
 *   import PaperFlip from './paper-flip.js';          // 또는 <script src> 후 window.PaperFlip
 *
 *   const flip = new PaperFlip(document.getElementById('note'), {
 *     mode : 'single',
 *     pages: [
 *       '<div class="cover">표지</div>',
 *       '<div class="sheet" contenteditable="true">첫 쪽</div>',
 *       '<div class="sheet" contenteditable="true">둘째 쪽</div>',
 *     ],
 *     onTurn: ({ index, page }) => console.log(index, page)
 *   });
 *
 *   flip.next();  flip.prev();  flip.goTo(4);
 *   flip.setMode('spread');                  // 읽던 자리를 유지한 채 다시 묶는다
 *   flip.set({ speed: 600, bend: 40 });      // 언제든 값만 바꿔도 된다
 *   flip.pageEl(2).innerHTML = '...';        // 살아 있는 DOM에 직접 쓴다
 *   flip.destroy();
 *
 * 쪽 내용은 호스트가 준 HTML 그대로다. 이 파일은 종이의 움직임과 빛만 맡는다.
 * 겉모습은 .pf-* 클래스와 --pf-paper 변수로 바꾼다.
 * ─────────────────────────────────────────────────────────
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PaperFlip = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ==========================================================
     설정
     ========================================================== */
  var DEFAULTS = {
    mode   : 'single',   // 'single' | 'spread'
    pages  : [],         // HTML 문자열 또는 Element의 배열
    aspect : 1.389,      // 쪽의 세로/가로 비

    speed  : 800,        // 한 번 넘기는 데 걸리는 시간(ms)
    ease   : 'out',      // 'out' | 'inout' | 'back' | 'linear'

    bend   : 55,         // 가장 크게 휠 때의 각도(도). 0이면 판자처럼 돈다
    grab   : 2.4,        // 클수록 모서리 쪽만 휜다 (0.9 = 장 전체가 고르게)
    segs   : 28,         // 휘는 장을 나눌 칸 수. 줄이면 가볍고 각지다
    gloss  : 0.05,       // 종이 광택 0~1

    shadow : 0,          // 모든 그림자의 세기 0~1. 0이면 그림자가 한 군데도 그려지지 않는다
    spread : 0,          // 그림자 번짐(px)
    thick  : 0,          // 종이 한 장의 두께(px)

    persp  : 1800,       // 원근(px)
    tilt   : 0,          // 책을 눕혀 보는 각도(도)

    showThrough: true,   // 한 쪽 모드에서 뒷면에 앞면 글자가 비치게 한다
    interactive: true,   // 모서리를 잡아끌 수 있게 한다
    keyboard   : true,   // ← → 키
    sound      : false,  // 넘김 소리

    onTurn : null,       // ({index, page, mode}) => {}
    onFlip : null        // ({index, angle, dir}) => {}  넘어가는 동안 매 프레임
  };

  /* ★ W16(2026-11-01) Rust 판 — /wasm/tc-web.js 가 먼저 실려 TcWeb 이 있으면 계산부(빛·이징·휘는 칸·깊이·그림자·칸 HTML)를
     rust/wasm/tc-web/src/pf.rs 로 돌린다. DOM 을 만들고 스타일을 꽂는 일은 여기 남는다. 없으면 아래 JS 그대로. */
  var TW = (typeof TcWeb === 'object' && TcWeb && typeof TcWeb.call === 'function') ? TcWeb : null;
  var RAD = Math.PI / 180;
  var KEY = 34, FILL = -30;           // 방 안의 빛 두 갈래
  function spec(n) {
    if (TW) return TW.call('pf.spec', [n]);
    return Math.max(
      Math.pow(Math.max(0, Math.cos((n - KEY) * RAD)), 14),
      Math.pow(Math.max(0, Math.cos((n - FILL) * RAD)), 14) * 0.7);
  }

  var EASES = {
    linear: function (t) { return t; },
    out   : function (t) { if (TW) return TW.call('pf.ease', ['out', t]); return 1 - Math.pow(1 - t, 3); },
    inout : function (t) { if (TW) return TW.call('pf.ease', ['inout', t]); return t < 0.5 ? 4*t*t*t : 1 - Math.pow(-2*t + 2, 3) / 2; },
    back  : function (t) { if (TW) return TW.call('pf.ease', ['back', t]); var c1 = 1.70158, c3 = c1 + 1;
                           return 1 + c3*Math.pow(t-1,3) + c1*Math.pow(t-1,2); }
  };

  /* ==========================================================
     스타일 (한 번만 심는다)
     ========================================================== */
  var CSS = [
    '.pf-root{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;',
      '--pf-paper:#f3f2ec;--pf-edge:#ddd9cb;--pf-pw:360px;--pf-ph:500px;--pf-persp:1800px;--pf-tilt:0deg}',

    /* 한 쪽 모드에서 책등 왼쪽으로 넘어간 종이를 잘라내는 틀.
       위·아래·오른쪽은 넉넉히 둔다. 들린 종이는 원근 때문에 최대 20%까지 커 보인다. */
    '.pf-frame{position:relative}',
    '.pf-single .pf-frame{overflow:hidden;display:flex;align-items:center;',
      'width:calc(var(--pf-pw) * 1.16);height:calc(var(--pf-ph) * 1.3);',
      'margin-right:calc(var(--pf-pw) * -0.16)}',
    '.pf-backgrip{display:none}',
    '.pf-single .pf-backgrip{display:block;position:absolute;left:0;top:0;bottom:0;',
      'width:34px;z-index:80;cursor:w-resize;touch-action:none}',

    '.pf-scene{position:relative;perspective:var(--pf-persp);perspective-origin:50% 42%;',
      'width:calc(var(--pf-pw) * 2);height:var(--pf-ph);transform-style:preserve-3d}',
    '.pf-single .pf-scene{width:var(--pf-pw)}',
    '.pf-book{position:absolute;inset:0;transform-style:preserve-3d;transform:rotateX(var(--pf-tilt))}',
    '.pf-leaves{position:absolute;inset:0;transform-style:preserve-3d}',

    /* 아래에 깔린 종이 더미 */
    '.pf-base{position:absolute;top:0;height:100%;width:50%;background:var(--pf-paper)}',
    '.pf-base-l{left:0;border-radius:10px 2px 2px 10px}',
    '.pf-base-r{left:calc(50% - 1px);width:calc(50% + 1px);border-radius:2px 10px 10px 2px}',
    '.pf-single .pf-base-l{display:none}',
    '.pf-single .pf-base-r{left:0;width:100%;border-radius:2px 10px 10px 2px}',
    '.pf-edges{position:absolute;top:2px;bottom:2px;width:9px;background:repeating-linear-gradient(',
      'to right, var(--pf-paper) 0 1.5px, var(--pf-edge) 1.5px 2.5px)}',
    '.pf-base-l .pf-edges{left:0;border-radius:8px 0 0 8px}',
    '.pf-base-r .pf-edges{right:0;border-radius:0 8px 8px 0}',

    /* 넘어가는 장이 아래 장에 드리우는 그림자 */
    '.pf-sweep{position:absolute;top:0;height:100%;pointer-events:none;opacity:0}',
    '.pf-sweep-r{left:50%;width:50%;transform-origin:left center;background:linear-gradient(',
      'to right, rgba(0,0,0,.66), rgba(0,0,0,.2) 62%, rgba(0,0,0,0))}',
    '.pf-sweep-l{left:0;width:50%;transform-origin:right center;background:linear-gradient(',
      'to left, rgba(0,0,0,.66), rgba(0,0,0,.2) 62%, rgba(0,0,0,0))}',
    '.pf-single .pf-sweep-r{left:0;width:100%}',
    '.pf-single .pf-sweep-l{display:none}',

    /* 종이 한 장 */
    '.pf-leaf{position:absolute;left:50%;top:0;width:var(--pf-pw);height:var(--pf-ph);',
      'transform-origin:left center;transform-style:preserve-3d;will-change:transform}',
    '.pf-single .pf-leaf{left:0}',
    '.pf-face{position:absolute;inset:0;overflow:hidden;background:var(--pf-paper);',
      'backface-visibility:hidden;-webkit-backface-visibility:hidden}',
    '.pf-face.pf-front{border-radius:2px 10px 10px 2px}',
    '.pf-face.pf-back{border-radius:10px 2px 2px 10px}',
    '.pf-face.pf-back,.pf-slice.pf-back{transform:rotateY(180deg)}',
    '.pf-leaf.pf-bending > .pf-face{display:none}',
    '.pf-page{position:absolute;inset:0;overflow:hidden}',

    /* 휘어지는 조각 */
    '.pf-bend{position:absolute;inset:0;transform-style:preserve-3d}',
    '.pf-seg{position:absolute;top:0;height:100%;transform-origin:left center;',
      'transform-style:preserve-3d;will-change:transform}',
    '.pf-seg > .pf-seg{left:100%}',
    '.pf-slice{position:absolute;top:0;left:0;height:100%;overflow:hidden;',
      'backface-visibility:hidden;-webkit-backface-visibility:hidden}',
    '.pf-slice .pf-face{inset:auto;top:0;transform:none;box-shadow:none;backface-visibility:visible}',
    '.pf-lit,.pf-gloss{position:absolute;inset:0;pointer-events:none;opacity:0}',
    '.pf-lit{background:#0f0d07}',
    '.pf-gloss{background:#fffaf0;mix-blend-mode:soft-light}',
    '.pf-shade{position:absolute;inset:0;pointer-events:none;opacity:0;background:#0f0d07}',

    /* 한 쪽 모드의 뒷면: 인쇄되지 않은 면에 글자만 비친다 */
    '.pf-ghost{position:absolute;inset:0;opacity:.085;filter:blur(.35px)}',

    /* 잡는 곳 */
    '.pf-grip{position:absolute;top:0;bottom:0;width:22%;cursor:grab;touch-action:none}',
    '.pf-face.pf-front > .pf-grip{right:0}',
    '.pf-face.pf-back > .pf-grip{left:0}',
    '.pf-grip:active{cursor:grabbing}'
  ].join('');

  function injectCSS() {
    if (document.getElementById('paper-flip-css')) return;
    var st = document.createElement('style');
    st.id = 'paper-flip-css';
    st.textContent = CSS;
    document.head.appendChild(st);
  }

  /* ==========================================================
     본체
     ========================================================== */
  function PaperFlip(host, opts) {
    if (!host) throw new Error('PaperFlip: 담을 요소가 필요합니다');
    injectCSS();

    this.host = host;
    this.o = {};
    for (var k in DEFAULTS) this.o[k] = DEFAULTS[k];
    for (var j in (opts || {})) this.o[j] = opts[j];

    this.pages   = (this.o.pages || []).slice();
    this.index   = 0;      // 넘어간 장 수
    this._leaves = [];
    this._active = null;   // {i, angle, dir}
    this._bend   = null;
    this._tween  = null;
    this._drag   = null;
    this._pw = 360; this._ph = 500;

    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    this._makeDOM();
    this._bindGlobal();
    this._fit();
    this._build();
  }

  var P = PaperFlip.prototype;

  /* ---------- 모양새 ---------- */
  P._single = function () { return this.o.mode === 'single'; };
  // 한 쪽 모드는 책등을 지나는 순간 이미 화면 밖이라, 거기까지만 움직인다
  P._turn   = function () { return this._single() ? 105 : 180; };
  P._last   = function () { return this._single() ? this._leaves.length - 1 : this._leaves.length; };
  P._count  = function () { return this._single() ? this.pages.length : Math.ceil(this.pages.length / 2); };

  P._makeDOM = function () {
    var d = document;
    var root = this.root = d.createElement('div');
    root.className = 'pf-root ' + (this._single() ? 'pf-single' : 'pf-spread');
    root.innerHTML =
      '<div class="pf-frame">' +
        '<div class="pf-backgrip"></div>' +
        '<div class="pf-scene">' +
          '<div class="pf-book">' +
            '<div class="pf-base pf-base-l"><span class="pf-edges"></span></div>' +
            '<div class="pf-base pf-base-r"><span class="pf-edges"></span></div>' +
            '<div class="pf-sweep pf-sweep-l"></div>' +
            '<div class="pf-sweep pf-sweep-r"></div>' +
            '<div class="pf-leaves"></div>' +
          '</div>' +
        '</div>' +
      '</div>';
    this.host.appendChild(root);

    this.frameEl  = root.querySelector('.pf-frame');
    this.sceneEl  = root.querySelector('.pf-scene');
    this.leavesEl = root.querySelector('.pf-leaves');
    this.sweepR   = root.querySelector('.pf-sweep-r');
    this.sweepL   = root.querySelector('.pf-sweep-l');
    this.baseEls  = root.querySelectorAll('.pf-base');

    var self = this;
    this._onBackGrip = function (e) { if (self.index > 0) self._startDrag(e, self.index - 1); };
    root.querySelector('.pf-backgrip').addEventListener('pointerdown', this._onBackGrip);
  };

  P._bindGlobal = function () {
    var self = this;
    this._onKey = function (e) {
      if (!self.o.keyboard) return;
      var t = e.target;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (e.key === 'ArrowRight') self.next();
      if (e.key === 'ArrowLeft')  self.prev();
    };
    document.addEventListener('keydown', this._onKey);

    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(function () { self._fit(); if (!self._active) self._paint(); });
      this._ro.observe(this.host);
    } else {
      this._onResize = function () { self._fit(); if (!self._active) self._paint(); };
      window.addEventListener('resize', this._onResize);
    }
  };

  /* ---------- 크기 ---------- */
  P._fit = function () {
    var r = this.host.getBoundingClientRect();
    var one = this._single(), a = this.o.aspect;
    var w = r.width  / (one ? 1.16 : 2);
    var h = r.height / (one ? 1.30 : 1);
    // 반 픽셀이 남으면 가운데가 갈라진다
    this._pw = Math.round(Math.max(80, Math.min(w, h / a)));
    this._ph = Math.round(this._pw * a);
    this.root.style.setProperty('--pf-pw', this._pw + 'px');
    this.root.style.setProperty('--pf-ph', this._ph + 'px');
    this.root.style.setProperty('--pf-persp', this.o.persp + 'px');
    this.root.style.setProperty('--pf-tilt', this.o.tilt + 'deg');
  };

  /* ---------- 장 만들기 ---------- */
  P._pageNode = function (n) {
    var src = this.pages[n];
    var el = document.createElement('div');
    el.className = 'pf-page';
    if (src == null) return el;
    if (typeof src === 'string') el.innerHTML = src;
    else el.appendChild(src);
    return el;
  };

  // 한 쪽: 앞면만 쓰고 뒷면은 비쳐 보이는 면 / 펼침: 한 장의 앞뒤가 서로 다른 쪽
  P._faceNode = function (i, side) {
    if (this._single()) {
      if (side === 'front') return this._pageNode(i);
      var g = document.createElement('div');
      g.className = 'pf-ghost';
      if (this.o.showThrough) g.appendChild(this._pageNode(i));
      return g;
    }
    return this._pageNode(side === 'front' ? i * 2 : i * 2 + 1);
  };

  P._build = function () {
    var self = this;
    this._dropBend();
    this.leavesEl.innerHTML = '';
    this._leaves = [];

    for (var i = 0; i < this._count(); i++) {
      var el = document.createElement('div');
      el.className = 'pf-leaf';
      var front = document.createElement('div'), back = document.createElement('div');
      front.className = 'pf-face pf-front';
      back.className  = 'pf-face pf-back';
      front.appendChild(this._faceNode(i, 'front'));
      back.appendChild(this._faceNode(i, 'back'));
      front.insertAdjacentHTML('beforeend', '<div class="pf-shade"></div><div class="pf-grip"></div>');
      back.insertAdjacentHTML('beforeend',  '<div class="pf-shade"></div><div class="pf-grip"></div>');
      el.appendChild(front); el.appendChild(back);

      if (this.o.interactive) {
        (function (idx) {
          el.querySelectorAll('.pf-grip').forEach(function (g) {
            g.addEventListener('pointerdown', function (e) { self._startDrag(e, idx); });
          });
        })(i);
      }
      this.leavesEl.appendChild(el);
      this._leaves.push({ el: el, front: front, back: back });
    }
    if (this.index > this._last()) this.index = Math.max(0, this._last());
    this._paint();
  };

  /* ==========================================================
     휘는 조각
     한 장을 세로로 N칸 내어 이어 붙인다. 칸마다 쪽 내용의 자기 몫만
     잘라 보여주므로 글자도 곡면을 따라 휜다. 넘어가는 장 하나만 만든다.
     ========================================================== */
  P._liveCopy = function (i, side) {
    // 화면에 있는 그대로를 뜬다. 사용자가 고쳐 쓴 글자도 그대로 휜다
    var lf = this._leaves[i];
    var src = (side === 'front' ? lf.front : lf.back).querySelector('.pf-page, .pf-ghost');
    var copy;
    if (this._single() && side === 'back') {
      copy = document.createElement('div');
      copy.className = 'pf-ghost';
      if (this.o.showThrough) {
        var inner = lf.front.querySelector('.pf-page');
        if (inner) copy.appendChild(inner.cloneNode(true));
      }
    } else {
      copy = src ? src.cloneNode(true) : document.createElement('div');
    }
    copy.querySelectorAll('[contenteditable]').forEach(function (e) { e.removeAttribute('contenteditable'); });
    copy.querySelectorAll('[id]').forEach(function (e) { e.removeAttribute('id'); });
    return copy;
  };

  P._makeBend = function (i) {
    this._dropBend();
    var lf = this._leaves[i], N = Math.max(2, this.o.segs | 0), w = this._pw / N;
    var pw = this._pw, ph = this._ph;
    var frontCopy = this._liveCopy(i, 'front'), backCopy = this._liveCopy(i, 'back');

    var wrap = document.createElement('div');
    wrap.className = 'pf-bend';
    var parent = wrap, segs = [];

    for (var k = 0; k < N; k++) {
      var seg = document.createElement('div');
      seg.className = 'pf-seg';
      seg.style.width = w + 'px';
      // 앞면은 책등부터, 뒷면은 180° 돌아 있으니 반대쪽부터 잘라 온다
      seg.innerHTML = TW ? TW.call('pf.segHtml', [k, N, w, pw, ph]) :
        '<div class="pf-slice pf-front" style="width:' + (w + 0.7) + 'px">' +
          '<div class="pf-face pf-front" style="left:' + (-k*w) + 'px;width:' + pw + 'px;height:' + ph + 'px"></div>' +
          '<div class="pf-lit"></div><div class="pf-gloss"></div></div>' +
        '<div class="pf-slice pf-back" style="width:' + (w + 0.7) + 'px">' +
          '<div class="pf-face pf-back" style="left:' + (-(N-1-k)*w) + 'px;width:' + pw + 'px;height:' + ph + 'px"></div>' +
          '<div class="pf-lit"></div><div class="pf-gloss"></div></div>';
      seg.querySelector('.pf-slice.pf-front .pf-face').appendChild(frontCopy.cloneNode(true));
      seg.querySelector('.pf-slice.pf-back  .pf-face').appendChild(backCopy.cloneNode(true));
      parent.appendChild(seg);
      parent = seg;
      segs.push({
        el   : seg,
        litF : seg.querySelector('.pf-slice.pf-front .pf-lit'),
        glsF : seg.querySelector('.pf-slice.pf-front .pf-gloss'),
        litB : seg.querySelector('.pf-slice.pf-back .pf-lit'),
        glsB : seg.querySelector('.pf-slice.pf-back .pf-gloss')
      });
    }
    lf.el.appendChild(wrap);
    lf.el.classList.add('pf-bending');
    this._bend = { i: i, wrap: wrap, segs: segs, N: N, w: w, reach: 1 };
  };

  P._dropBend = function () {
    if (!this._bend) return;
    var lf = this._leaves[this._bend.i];
    if (lf) lf.el.classList.remove('pf-bending');
    this._bend.wrap.remove();
    this._bend = null;
  };

  /* 끌려가는 모서리가 앞서고 책등 쪽이 뒤따른다.
     칸마다 서는 각도를 따로 구해서, 그 각도로 기울이고 그 각도로 빛을 준다. */
  P._shape = function (A, dir) {
    var b = this._bend, o = this.o;
    if (TW) {
      var r = TW.call('pf.shape', [A, dir, { bend: o.bend, gloss: o.gloss, grab: o.grab, shadow: o.shadow }, b.N, b.w, this._pw]);
      for (var q = 0; q < b.N; q++) {
        var sq = b.segs[q], v = r.segs[q];
        sq.el.style.transform = 'rotateY(' + v[0] + 'deg)';
        sq.litF.style.opacity = v[1]; sq.litB.style.opacity = v[2]; sq.glsF.style.opacity = v[3]; sq.glsB.style.opacity = v[4];
      }
      b.reach = r.reach;
      return;
    }
    var p = A / 180;
    var B = o.bend * Math.pow(Math.sin(p * Math.PI), 0.8);   // 양 끝에서는 평평
    var gate = o.gloss * Math.min(1, B / 5);                 // 평평할 때는 반짝이지 않는다
    var prev = A, x = 0;

    for (var k = 0; k < b.N; k++) {
      var s = b.segs[k];
      // 책등(A)에서 모서리(A + dir·B)까지. 책상면(0°·180°)은 넘지 않는다
      var th = Math.max(0, Math.min(180, A + dir * B * Math.pow((k + 0.5) / b.N, o.grab)));
      s.el.style.transform = 'rotateY(' + (prev - th).toFixed(3) + 'deg)';
      prev = th;

      var c = Math.cos(th * RAD);
      x += b.w * c;                                          // 휜 상태의 실제 가로 길이

      s.litF.style.opacity = Math.min(0.95, o.shadow * 0.92 * Math.max(0, 1 - c)).toFixed(3);
      s.litB.style.opacity = Math.min(0.95, o.shadow * 0.92 * Math.max(0, 1 + c)).toFixed(3);
      s.glsF.style.opacity = (gate * spec(th)).toFixed(3);
      s.glsB.style.opacity = (gate * spec(th - 180)).toFixed(3);
    }
    b.reach = x / this._pw;                                  // 1(오른쪽 끝) → -1(왼쪽 끝)
  };

  /* ==========================================================
     그리기
     ========================================================== */
  P._angleOf = function (i) {
    if (this._active && this._active.i === i) return this._active.angle;
    return i < this.index ? 180 : 0;
  };

  P._paint = function () {
    var o = this.o, L = this._leaves.length;
    var t = Math.max(o.thick, 0.05);        // 두께 0이어도 겹침 순서는 남긴다
    var CAP = 8;
    var topZ   = 1.2 + Math.min(CAP, t * L);
    var sweepZ = topZ + 0.6;                // 그림자는 맨 위 장에
    var liveZ  = topZ + 2.4;                // 넘어가는 장은 그 위

    for (var i = 0; i < L; i++) {
      var lf = this._leaves[i], a = this._angleOf(i);
      var on = this._active && this._active.i === i;
      if (TW) {
        var lr = TW.call('pf.leaf', [i, this.index, L, a, !!on, !!this._bend, { thick: o.thick, shadow: o.shadow, spread: o.spread }]);
        lf.el.style.transform = lr.transform;
        lf.el.style.zIndex = lr.zIndex;
        if (lr.drop !== undefined) {
          lf.front.querySelector('.pf-shade').style.opacity = lr.shadeF;
          lf.back .querySelector('.pf-shade').style.opacity = lr.shadeB;
          lf.front.style.boxShadow = lr.drop;
          lf.back.style.boxShadow  = lr.drop;
        }
        continue;
      }
      var z  = on ? liveZ
             : 1.2 + (i < this.index ? Math.min(CAP, t * (i + 1))
                                     : Math.min(CAP, t * (L - i)));
      // 들어올림을 회전보다 먼저 적용해야 회전축이 책등에 고정된다.
      // 순서를 바꾸면 축이 각도에 따라 옆으로 밀려 가운데가 어긋난다.
      lf.el.style.transform = 'translateZ(' + z + 'px) rotateY(' + (-a) + 'deg)';
      lf.el.style.zIndex = on ? L + 20 : (i < this.index ? i + 1 : L - i);

      if (!on || !this._bend) {
        var up = Math.sin(a * RAD), cos = Math.cos(a * RAD);
        lf.front.querySelector('.pf-shade').style.opacity = (o.shadow * 0.45 * (1 - cos)).toFixed(3);
        lf.back .querySelector('.pf-shade').style.opacity = (o.shadow * 0.45 * (1 + cos)).toFixed(3);
        var edge = 2 + 24 * up;
        var drop = '0 ' + (edge*0.5).toFixed(1) + 'px ' + (edge + o.spread*up).toFixed(1) +
                   'px rgba(0,0,0,' + (o.shadow * (0.42*up + 0.10)).toFixed(3) + ')';
        lf.front.style.boxShadow = drop;
        lf.back.style.boxShadow  = drop;
      }
    }

    if (TW && this._active && this._bend) {
      this._shape(this._active.angle, this._active.dir || 1);
      var sw = TW.call('pf.sweep', [this._active.angle, this._bend.reach, L, { thick: o.thick, shadow: o.shadow, spread: o.spread, persp: o.persp }]);
      this.sweepR.style.filter = this.sweepL.style.filter = sw.blur;
      this.sweepR.style.zIndex = this.sweepL.style.zIndex = sw.zIndex;
      this.sweepR.style.opacity = sw.opR; this.sweepR.style.transform = sw.trR;
      this.sweepL.style.opacity = sw.opL; this.sweepL.style.transform = sw.trL;
      if (o.onFlip) o.onFlip({ index: this._active.i, angle: this._active.angle, dir: this._active.dir });
    } else if (this._active && this._bend) {
      this._shape(this._active.angle, this._active.dir || 1);
      var p = this._active.angle / 180;
      var fade = Math.min(1, 7*p, 7*(1-p));
      var depth = o.shadow * fade * (0.4 + 0.6 * Math.sin(p * Math.PI));
      var r = Math.max(0, this._bend.reach), l = Math.max(0, -this._bend.reach);
      var cz = 1 - sweepZ / o.persp;        // 띄운 만큼 커 보이는 것을 되돌린다
      var blur = 'blur(' + (o.spread * 0.55) + 'px)';
      this.sweepR.style.filter = this.sweepL.style.filter = blur;
      this.sweepR.style.zIndex = this.sweepL.style.zIndex = L + 10;   // 정지한 장 위, 넘어가는 장 아래
      this.sweepR.style.opacity = (depth * Math.min(1, r*1.6)).toFixed(3);
      this.sweepR.style.transform = 'translateZ(' + sweepZ + 'px) scale(' + cz.toFixed(4) + ') scaleX(' + (0.04 + 0.96*r).toFixed(3) + ')';
      this.sweepL.style.opacity = (depth * Math.min(1, l*1.6)).toFixed(3);
      this.sweepL.style.transform = 'translateZ(' + sweepZ + 'px) scale(' + cz.toFixed(4) + ') scaleX(' + (0.04 + 0.96*l).toFixed(3) + ')';
      if (o.onFlip) o.onFlip({ index: this._active.i, angle: this._active.angle, dir: this._active.dir });
    } else {
      this.sweepR.style.opacity = this.sweepL.style.opacity = 0;
    }

    for (var b = 0; b < this.baseEls.length; b++) {
      this.baseEls[b].style.boxShadow = TW ? TW.call('pf.baseShadow', [o.shadow]) :
        '0 1px 0 rgba(255,255,255,.5) inset, 0 22px 34px -18px rgba(0,0,0,' + (o.shadow * 0.78).toFixed(3) + ')';
    }
  };

  /* ==========================================================
     넘기기
     ========================================================== */
  P._run = function (to, done) {
    var self = this, a = this._active, from = a.angle;
    a.dir = to > from ? 1 : -1;             // 휘는 쪽은 움직이는 쪽을 따른다
    if (Math.abs(to - from) < 0.5) { done && done(); return; }
    var dur = this.o.speed * Math.abs(to - from) / this._turn();
    var ease = EASES[this.o.ease] || EASES.out;
    var t0 = null;
    cancelAnimationFrame(this._tween);
    this._paint();                          // 시작 자세를 먼저 보여준다
    function step(now) {
      if (t0 === null) t0 = now;            // 시각은 rAF가 준 것만 쓴다
      var k = Math.min(1, (now - t0) / Math.max(60, dur));
      a.angle = from + (to - from) * ease(k);
      self._paint();
      if (k < 1) self._tween = requestAnimationFrame(step);
      else { self._tween = null; done && done(); }
    }
    this._tween = requestAnimationFrame(step);
  };

  P._finish = function (moved) {
    this._dropBend();
    this._active = null;
    this._paint();
    if (moved && this.o.onTurn)
      this.o.onTurn({ index: this.index, page: this.currentPage(), mode: this.o.mode });
  };

  P._flip = function (dir) {
    if (this._tween) return false;
    var i = dir > 0 ? this.index : this.index - 1;
    if (i < 0 || i >= this._last()) return false;
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    var self = this, T = this._turn();
    this._active = { i: i, angle: dir > 0 ? 0 : T, dir: dir };
    this._makeBend(i);
    this._sound();
    this._run(dir > 0 ? T : 0, function () { self.index += dir; self._finish(true); });
    return true;
  };

  /* ---------- 끌기 ---------- */
  P._startDrag = function (e, i) {
    if (this._tween || !this.o.interactive) return;
    var forward = i === this.index, backward = i === this.index - 1;
    if (!forward && !backward) return;
    if (forward && this.index >= this._last()) return;
    e.preventDefault();
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();

    var r = this.sceneEl.getBoundingClientRect(), one = this._single();
    this._drag = {
      i: i, forward: forward, moved: false,
      spine: one ? r.left : r.left + r.width / 2,   // 한 쪽 모드의 책등은 쪽의 왼쪽 끝
      half : one ? r.width : r.width / 2
    };
    this._active = { i: i, angle: forward ? 0 : this._turn(), dir: forward ? 1 : -1 };
    this._makeBend(i);
    this._sound();

    var self = this;
    this._onMove = function (ev) {
      if (!self._drag) return;
      self._drag.moved = true;
      var ratio = (ev.clientX - self._drag.spine) / self._drag.half;
      var next = Math.max(0, Math.min(self._turn(), (1 - ratio) * 90));
      if (Math.abs(next - self._active.angle) > 0.4) self._active.dir = next > self._active.angle ? 1 : -1;
      self._active.angle = next;
      self._paint();
    };
    this._onUp = function () { self._endDrag(); };
    window.addEventListener('pointermove', this._onMove);
    window.addEventListener('pointerup', this._onUp);
    window.addEventListener('pointercancel', this._onUp);
  };

  P._endDrag = function () {
    window.removeEventListener('pointermove', this._onMove);
    window.removeEventListener('pointerup', this._onUp);
    window.removeEventListener('pointercancel', this._onUp);
    if (!this._drag) return;
    var d = this._drag, self = this, T = this._turn();
    this._drag = null;
    if (!d.moved) { this._finish(false); this._flip(d.forward ? 1 : -1); return; }
    var goes = d.forward ? this._active.angle > 88 : this._active.angle < 92;
    this._run(goes ? (d.forward ? T : 0) : (d.forward ? 0 : T), function () {
      if (goes) self.index += d.forward ? 1 : -1;
      self._finish(goes);
    });
  };

  /* ---------- 넘김 소리 ---------- */
  P._sound = function () {
    if (!this.o.sound) return;
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      this._ac = this._ac || new AC();
      var ac = this._ac;
      if (!this._noise) {
        var len = ac.sampleRate * 0.5;
        this._noise = ac.createBuffer(1, len, ac.sampleRate);
        var d = this._noise.getChannelData(0);
        for (var i = 0; i < len; i++) d[i] = (Math.random()*2 - 1) * Math.pow(1 - i/len, 2);
      }
      var src = ac.createBufferSource(); src.buffer = this._noise;
      var bp = ac.createBiquadFilter(); bp.type = 'bandpass'; bp.Q.value = 0.9;
      bp.frequency.setValueAtTime(900, ac.currentTime);
      bp.frequency.exponentialRampToValueAtTime(2600, ac.currentTime + Math.min(0.5, this.o.speed/1600));
      var g = ac.createGain();
      g.gain.setValueAtTime(0.0001, ac.currentTime);
      g.gain.exponentialRampToValueAtTime(0.09, ac.currentTime + 0.05);
      g.gain.exponentialRampToValueAtTime(0.0001, ac.currentTime + Math.min(0.6, this.o.speed/1200));
      src.connect(bp).connect(g).connect(ac.destination);
      src.start(); src.stop(ac.currentTime + 0.7);
    } catch (e) {}
  };

  /* ==========================================================
     공개 API
     ========================================================== */
  P.next = function () { return this._flip(1); };
  P.prev = function () { return this._flip(-1); };

  P.goTo = function (n) {                      // 쪽 번호로 간다
    var target = this._single() ? n : Math.floor(n / 2);
    target = Math.max(0, Math.min(target, this._last()));
    if (this._tween || target === this.index) return false;
    this._dropBend(); this._active = null;
    this.index = target;
    this._paint();
    if (this.o.onTurn) this.o.onTurn({ index: this.index, page: this.currentPage(), mode: this.o.mode });
    return true;
  };

  P.currentPage = function () { return this._single() ? this.index : this.index * 2; };
  P.pageCount   = function () { return this.pages.length; };
  P.canNext     = function () { return this.index < this._last(); };
  P.canPrev     = function () { return this.index > 0; };
  P.pageEl      = function (n) {               // 살아 있는 쪽 DOM
    var i = this._single() ? n : Math.floor(n / 2);
    var lf = this._leaves[i];
    if (!lf) return null;
    var side = this._single() ? 'front' : (n % 2 === 0 ? 'front' : 'back');
    return lf[side].querySelector('.pf-page');
  };

  P.setPages = function (pages, keepIndex) {
    this.pages = (pages || []).slice();
    if (!keepIndex) this.index = 0;
    this._build();
  };

  P.set = function (patch) {                   // 값만 바꾼다
    var rebuild = false;
    for (var k in patch) {
      if (k === 'mode' && patch[k] !== this.o.mode) { this.setMode(patch[k]); continue; }
      if (k === 'pages') { this.setPages(patch[k], true); continue; }
      if (k === 'aspect') rebuild = true;
      this.o[k] = patch[k];
    }
    this._fit();
    if (rebuild) this._build(); else this._paint();
  };

  P.setMode = function (mode) {
    if (mode === this.o.mode) return;
    if (this._tween) { cancelAnimationFrame(this._tween); this._tween = null; }
    this._dropBend(); this._active = null; this._drag = null;
    var was = this._single();
    this.o.mode = mode;
    this.index = was ? Math.floor(this.index / 2) : this.index * 2;   // 읽던 자리를 유지한다
    this.root.className = 'pf-root ' + (this._single() ? 'pf-single' : 'pf-spread');
    this._fit();
    this._build();
  };

  P.refresh = function () { this._fit(); this._paint(); };

  P.destroy = function () {
    if (this._tween) cancelAnimationFrame(this._tween);
    if (this._onMove) {
      window.removeEventListener('pointermove', this._onMove);
      window.removeEventListener('pointerup', this._onUp);
      window.removeEventListener('pointercancel', this._onUp);
    }
    document.removeEventListener('keydown', this._onKey);
    if (this._ro) this._ro.disconnect();
    else if (this._onResize) window.removeEventListener('resize', this._onResize);
    this.root.remove();
    this._leaves = [];
  };

  PaperFlip.defaults = DEFAULTS;
  PaperFlip._calc = { spec: spec, ease: function (name, t) { return (EASES[name] || EASES.out)(t); } };   /* 차등 시험용(JS↔Rust) */
  return PaperFlip;
});
