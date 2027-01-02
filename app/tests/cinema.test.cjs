// Проверки без интернета, WebView и публичного сервера.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "../src/cinema.ts"), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const cinema = {};
new Function("exports", outputText)(cinema);
const { CINEMAS, cinemaDefaultHost, cinemaPage, cinemaRoom, cinemaMedia, isDirectSiteUrl, shouldSync, positionAt } = cinema;

test("Открываются основные адреса LordFilm и Zona, а также их зеркала", () => {
  for (const site of CINEMAS) assert.equal(cinemaPage(site.home).site, site);
  assert.equal(
    cinemaPage("https://harry-potteer-lordfilm.ru/?ysclid=myaksw2rwk175506409").site.id,
    "lordfilm",
  );
  assert.equal(cinemaPage("https://ru9.zona-tv.link/").site.id, "zona");
  assert.equal(cinemaPage("https://w140.zona.plus/movies/1").site.id, "zona");
  assert.equal(cinemaPage("https://lordfilm.com.ua/").site.id, "lordfilm");
  for (const bad of [
    "https://filmlord.tv.example.org/movie/", "https://ru8.zona-tv.link:8080/a",
    "https://filmlord.tv@127.0.0.1/", "https://user@filmlord.tv/",
    "https://lordfilm.evil.co.uk/", "https://zona.evil.org/",
    "https://arizona.edu/", "https://ozon.ru/",
    "https://lordfilm.localhost/", "https://xn--lordfilm-test.ru/",
    "https://filmlord.tv./movie/",
    "http://filmlord.tv/", "file:///test", "нет адреса",
  ]) assert.equal(cinemaPage(bad), null, bad);
});

test("Прямые ссылки LordFilm не перехватываются в веб-кинотеатр", () => {
  assert.equal(isDirectSiteUrl("https://harry-potteer-lordfilm.ru/?ysclid=myaksw2rwk175506409"), true);
  assert.equal(isDirectSiteUrl("https://lordfilm.ru/film/123.html"), true);
  assert.equal(isDirectSiteUrl("https://sub.lordfilm.ru/1"), true);
  assert.equal(isDirectSiteUrl("https://rik-and-morti-lordserials.ru/?ysclid=mydlsawowj9817035"), true);
  assert.equal(isDirectSiteUrl("https://lordserials.ru/"), true);
  assert.equal(isDirectSiteUrl("https://mg.lordfilm.md/serialy/20284-mentalist-2008.html"), true);
  assert.equal(isDirectSiteUrl("https://bibliotekari-lordfilmi.ru/film/bratya-iz-grimsbi-2016/?ysclid=myeinlgogt534722407"), true);
  assert.equal(isDirectSiteUrl("https://mirror-lordfilme.ru/film/123"), true);
  assert.equal(isDirectSiteUrl("https://lordserialz.ru/"), true);
  assert.equal(isDirectSiteUrl("https://mirror-filmlordi.ru/film/123"), true);
  assert.equal(isDirectSiteUrl("https://filmlord.tv/movie/"), false);
  assert.equal(isDirectSiteUrl("https://zona.movie/series/harry-potter-56732/"), true);
  assert.equal(isDirectSiteUrl("https://ru8.zona-tv.link/"), true);
  assert.equal(isDirectSiteUrl("https://w140.zona.plus/movies/1"), true);
  assert.equal(isDirectSiteUrl("https://notlordfilm.ru/film/123"), true);
  assert.equal(isDirectSiteUrl("https://notlordserials.ru/film/123"), true);
  assert.equal(isDirectSiteUrl("https://arizona.edu/"), false);
  assert.equal(isDirectSiteUrl("https://vid1.fotpro135alto.com/serial/hash/iframe"), true);
  assert.equal(isDirectSiteUrl("https://cdn.lordfilm64.com/?token_movie=aa&token=bb"), true);
  assert.equal(isDirectSiteUrl("https://kodikplayer.com/serial/40036/hash/720p"), true);
  assert.equal(isDirectSiteUrl("https://kodikplayer.com/find-player?kinopoiskID=749374"), true);
  assert.equal(isDirectSiteUrl("https://675812196.videoframe2.com/embed-kp/412344"), true);
  assert.equal(isDirectSiteUrl("https://kurolesya.link/balancer-api/iframe?movie_id=2368&token=abc"), true);
  assert.equal(isDirectSiteUrl("https://64650e1b.obrut.show/embed/UTN/content/QN4IjN"), true);
  assert.equal(isDirectSiteUrl("https://www.youtube.com/embed/abc"), false);
});

test("Комнате достаётся карточка без параметров, ссылок плеера и фрагмента", () => {
  for (const site of CINEMAS) {
    const input = new URL("/movie/123?session=test#secret", site.home);
    const media = cinemaMedia(site, input.pathname, "  Название | фильма  ");
    assert.equal(media.startsWith("http"), false);
    assert.deepEqual(cinemaRoom(media), {
      site, host: cinemaDefaultHost(site), url: input.origin + "/movie/123", title: "Название фильма", pick: "",
    });
    const unsafe = cinemaMedia(site, "/a?private=123", "https://host.test/video?key=abc");
    assert.equal(cinemaRoom(unsafe).url, site.home);
    assert.equal(cinemaRoom(unsafe).title, "Видео");
  }
  const lord = CINEMAS[0];
  const mirrorMedia = cinemaMedia(lord, "/?ysclid=myaksw2rwk175506409", "Гарри Поттер", "harry-potteer-lordfilm.ru");
  assert.equal(mirrorMedia, "[LordFilm] Гарри Поттер | harry-potteer-lordfilm.ru/");
  assert.deepEqual(cinemaRoom(mirrorMedia), {
    site: lord, host: "harry-potteer-lordfilm.ru", url: "https://harry-potteer-lordfilm.ru/", title: "Гарри Поттер", pick: "",
  });
  const pickedMedia = cinemaMedia(lord, "/", "Тайная комната", "harry-potteer-lordfilm.ru", "f=2,p=0");
  assert.equal(pickedMedia, "[LordFilm] Тайная комната | harry-potteer-lordfilm.ru/ | f=2,p=0");
  assert.deepEqual(cinemaRoom(pickedMedia), {
    site: lord, host: "harry-potteer-lordfilm.ru", url: "https://harry-potteer-lordfilm.ru/", title: "Тайная комната", pick: "f=2,p=0",
  });
  const badPickMedia = cinemaMedia(lord, "/", "Фильм", "harry-potteer-lordfilm.ru", "x=1;bad");
  assert.equal(badPickMedia, "[LordFilm] Фильм | harry-potteer-lordfilm.ru/");
  assert.equal(cinemaRoom("[LordFilm] Фильм | harry-potteer-lordfilm.ru/ | x=1"), null);
  const badHostMedia = cinemaMedia(lord, "/movie/1", "Фильм", "evil.example.org");
  assert.equal(cinemaRoom(badHostMedia).url, lord.home);
  const crossSite = cinemaRoom("[Zona] Фильм | harry-potteer-lordfilm.ru/movie/1");
  assert.equal(crossSite, null);
  assert.equal(cinemaRoom("[LordFilm] Фильм | lordfilm.evil.co.uk/movie/1"), null);
  for (const path of ["//other.test/", "/%2fother.test/", "/../", "/\\other.test", "/a?session=test", "/x#key"]) {
    assert.equal(cinemaRoom("[Zona] Ролик | " + path), null);
  }
  assert.equal(cinemaRoom("Фильм.mp4"), null);
  assert.equal(cinemaRoom("https://filmlord.tv/"), null);
});

test("При паузе часы стоят. Перемотка и запуск уходят сразу, обычные сверки реже", () => {
  const running = { playback: { media: "a", paused: false, position: 11 }, at: 1000 };
  const stopped = { playback: { ...running.playback, paused: true }, at: 1000 };
  assert.equal(positionAt(running, 1500), 11.5);
  assert.equal(positionAt(stopped, 30000), 11);
  assert.equal(shouldSync(null, running.playback, 1010), true);
  assert.equal(shouldSync(running, { paused: false, position: 11.4 }, 1400), false);
  assert.equal(shouldSync(running, { paused: false, position: 13 }, 3000), true);
  assert.equal(shouldSync(stopped, stopped.playback, 30000), false);
  assert.equal(shouldSync(stopped, running.playback, 1010), true);
  assert.equal(shouldSync(stopped, { paused: true, position: 40 }, 1150), true);
});

test("Первая сборка кинотеатра передаёт название и путь как одно поле", () => {
  const lord = cinemaRoom("[LordFilm] Мстители: Доктор Дум (фильм 2026) смотреть онлайн | /76642-mstiteli-doktor-dum.html");
  assert.equal(lord.site.id, "lordfilm");
  assert.equal(lord.url, "https://filmlord.tv/76642-mstiteli-doktor-dum.html");
  const zona = cinemaRoom("[Zona] Фильм | /movie/123");
  assert.equal(zona.site.id, "zona");
  assert.equal(zona.url, "https://ru8.zona-tv.link/movie/123");
});

test("Реклама исключается из синхронизации, после ролика возвращается исходный звук", () => {
  let tick;
  const video = {
    muted: false, ad: true, closest() { return this.ad; },
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 620, bottom: 300 }),
    currentTime: 4, paused: false, videoWidth: 620, duration: 30, readyState: 4,
  };
  const win = { addEventListener() {} };
  const context = vm.createContext({
    window: win, parent: win, innerWidth: 800, innerHeight: 500,
    setInterval(fn) { tick = fn; }, crypto: { randomUUID: () => "abc" },
    document: {
      createElement: () => ({}), addEventListener() {},
      querySelectorAll: (selector) => selector === "video" ? [video] : [],
      querySelector: () => ({ textContent: "Тест" }),
    },
  });
  for (const script of ["cinema_ads.js", "cinema.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "../src-tauri/src", script), "utf8"), context);
  }
  tick();
  assert.equal(video.muted, true);
  assert.equal(win.__bhCinema.read(), null);
  video.ad = false;
  tick();
  assert.equal(video.muted, false);
  assert.equal(win.__bhCinema.read().position, 4);
  video.muted = true;
  video.ad = true;
  tick();
  video.ad = false;
  tick();
  assert.equal(video.muted, true);
  assert.equal(video.currentTime, 4);
});

test("Скрипт выбирает большое видео, не читает src и не управляет чужим плеером", () => {
  const makePlayer = (width) => ({
    getBoundingClientRect: () => ({ top: 0, left: 0, right: width, bottom: 200 }),
    get src() { throw Error("Ссылка на поток не нужна"); },
    currentTime: 3, paused: true, videoWidth: width, duration: 3600, readyState: 4,
    async play() { this.paused = false; }, pause() { this.paused = true; },
  });
  const preview = makePlayer(80), movie = makePlayer(600);
  const win = { addEventListener() {} };
  let key = 0;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src-tauri/src/cinema.js"), "utf8"), {
    window: win, parent: win, innerWidth: 800, innerHeight: 500,
    crypto: { randomUUID: () => String(++key) },
    document: {
      querySelectorAll: () => [preview, movie],
      querySelector: () => ({ textContent: "Тест" }),
    },
  });
  const clock = win.__bhCinema;
  const video = clock.read();
  assert.equal(video.title, "Тест");
  clock.follow({ key: "foreign", position: 17, paused: false });
  assert.equal(movie.currentTime, 3);
  clock.follow({ key: video.key, position: 17, paused: false });
  assert.equal(movie.currentTime, 17);
  assert.equal(movie.paused, false);
  assert.equal(preview.currentTime, 3);
  clock.follow({ key: video.key, position: 17.1, paused: true });
  assert.equal(movie.paused, true);
  assert.equal(movie.currentTime, 17);
});

test("Режим «Только плеер» выделяет плеер с переключателем и не захватывает заголовок/соцсети", () => {
  const makeEl = (tag, rect, opts = {}) => {
    const attrs = new Map(Object.entries(opts.attrs || {}));
    const el = {
      tagName: tag.toUpperCase(),
      isConnected: true,
      parentElement: null,
      children: [],
      textContent: opts.text || "",
      getAttribute: (k) => attrs.has(k) ? attrs.get(k) : null,
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: (k) => attrs.delete(k),
      hasAttribute: (k) => attrs.has(k),
      getBoundingClientRect: () => rect,
      contains(target) {
        if (target === this) return true;
        return this.children.some((c) => c.contains(target));
      },
      querySelector(selector) {
        if (opts.matches?.(selector)) return this;
        for (const c of this.children) {
          const hit = c.querySelector(selector);
          if (hit) return hit;
        }
        return null;
      },
      appendChild(child) {
        child.parentElement = this;
        child.isConnected = true;
        this.children.push(child);
        return child;
      },
    };
    return el;
  };

  const docEl = makeEl("html", { width: 1000, height: 800 });
  const head = makeEl("head", { width: 0, height: 0 });
  const body = makeEl("body", { width: 1000, height: 800 });
  docEl.appendChild(head);
  docEl.appendChild(body);

  const pageWrapper = makeEl("div", { width: 900, height: 700 }, {
    text: "Гарри Поттер описание и соцсети",
    matches: (sel) => sel.includes("h1") || sel.includes("share"),
  });
  const playerBox = makeEl("div", { width: 660, height: 420 }, {
    text: "Плеер 1 Плеер 2",
    matches: (sel) => sel.includes("button"),
  });
  const slot = makeEl("div", { width: 640, height: 360 });
  const iframe = makeEl("iframe", { width: 640, height: 360 }, {
    attrs: { src: "https://player.example.test/embed/1" },
  });
  slot.appendChild(iframe);
  playerBox.appendChild(slot);
  pageWrapper.appendChild(playerBox);
  body.appendChild(pageWrapper);

  const allNodes = [docEl, head, body, pageWrapper, playerBox, slot, iframe];
  const queryAll = (sel) => {
    if (sel === "iframe") return [iframe];
    if (sel === "video") return [];
    const attrMatch = sel.match(/^\[([a-z0-9-]+)\]$/i);
    if (attrMatch) return allNodes.filter((n) => n.hasAttribute(attrMatch[1]));
    return [];
  };

  const win = { addEventListener() {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src-tauri/src/cinema.js"), "utf8"), {
    window: win, parent: win, innerWidth: 1000, innerHeight: 800,
    getComputedStyle: () => ({ display: "block", visibility: "visible" }),
    document: {
      documentElement: docEl,
      head,
      body,
      createElement: (tag) => makeEl(tag, { width: 0, height: 0 }),
      querySelectorAll: queryAll,
      querySelector: (sel) => {
        const list = queryAll(sel);
        return list.length ? list[0] : null;
      },
      addEventListener() {},
    },
  });

  const snap = win.__bhCinema.snapshot();
  assert.equal(snap.hasPlayer, true);
  assert.equal(snap.playerOnly, true);
  assert.equal(docEl.getAttribute("data-bh-player-only"), "1");
  assert.equal(playerBox.getAttribute("data-bh-player-root"), "1");
  assert.equal(slot.getAttribute("data-bh-player-slot"), "1");
  assert.equal(iframe.getAttribute("data-bh-player-frame"), "1");
  assert.equal(pageWrapper.getAttribute("data-bh-player-ancestor"), "1");
  assert.equal(pageWrapper.getAttribute("data-bh-player-root"), null);

  assert.equal(win.__bhCinema.setPlayerOnly(false), false);
  assert.equal(docEl.getAttribute("data-bh-player-only"), null);
  assert.equal(playerBox.getAttribute("data-bh-player-root"), null);

  assert.equal(win.__bhCinema.setPlayerOnly(true), true);
  assert.equal(docEl.getAttribute("data-bh-player-only"), "1");
  assert.equal(playerBox.getAttribute("data-bh-player-root"), "1");
});

test("kinobalancer: корневой контейнер, отсутствие лишнего сброса атрибутов, readPick/readTitle и applyPick", () => {
  let setCount = 0;
  const makeEl = (tag, rect, opts = {}) => {
    const attrs = new Map(Object.entries(opts.attrs || {}));
    const classes = new Set(opts.classes || []);
    const el = {
      tagName: tag.toUpperCase(),
      isConnected: true,
      parentElement: null,
      children: [],
      textContent: opts.text || "",
      classList: {
        contains: (c) => classes.has(c),
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
      },
      getAttribute: (k) => attrs.has(k) ? attrs.get(k) : null,
      setAttribute: (k, v) => {
        if (k === "data-bh-player-root") setCount++;
        attrs.set(k, String(v));
      },
      removeAttribute: (k) => attrs.delete(k),
      hasAttribute: (k) => attrs.has(k),
      getBoundingClientRect: () => rect,
      closest(sel) {
        let cur = this;
        while (cur) {
          if (sel === ".kinobalancer" && cur.classList.contains("kinobalancer")) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      contains(target) {
        if (target === this) return true;
        return this.children.some((c) => c.contains(target));
      },
      querySelectorAll(sel) {
        if (sel === ".kinobalancer-films .btn") return filmBtns.filter((b) => this.contains(b));
        if (sel === ".kinobalancer-players .btn") return playerBtns.filter((b) => this.contains(b));
        if (sel === ".kinobalancer-episodes .btn") return [];
        if (sel === "iframe") return [iframe].filter((n) => this.contains(n));
        if (sel === "video") return [video];
        const attrMatch = sel.match(/^\[([a-z0-9-]+)\]$/i);
        if (attrMatch) return allNodes.filter((n) => this.contains(n) && n.hasAttribute(attrMatch[1]));
        return [];
      },
      querySelector(sel) {
        if (sel === ".kinobalancer-films .btn.active") return filmBtns.find((b) => b.classList.contains("active")) || null;
        if (sel === ".kinobalancer-episodes .btn.active") return null;
        if (sel === "h1") return h1;
        const list = this.querySelectorAll(sel);
        return list.length ? list[0] : null;
      },
      click() {
        opts.onClick?.(this);
      },
      appendChild(child) {
        child.parentElement = this;
        child.isConnected = true;
        this.children.push(child);
        return child;
      },
    };
    return el;
  };

  const docEl = makeEl("html", { width: 1200, height: 800 });
  const head = makeEl("head", { width: 0, height: 0 });
  const body = makeEl("body", { width: 1200, height: 800 });
  const h1 = makeEl("h1", { width: 900, height: 40 }, { text: "Гарри Поттер все части" });
  const kb = makeEl("div", { width: 1000, height: 500 }, { classes: ["kinobalancer"] });
  const playersBox = makeEl("div", { width: 1000, height: 40 }, { classes: ["kinobalancer-players"] });
  const frameBox = makeEl("div", { width: 700, height: 460 }, { classes: ["kinobalancer-frame"] });
  const filmsBox = makeEl("div", { width: 300, height: 460 }, { classes: ["kinobalancer-films"] });
  const iframe = makeEl("iframe", { top: 0, left: 0, right: 700, bottom: 460, width: 700, height: 460 }, {
    attrs: { src: "https://player.example.test/embed/1" },
  });
  const video = {
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 700, bottom: 460, width: 700, height: 460 }),
    currentTime: 10, duration: 7200, paused: false, videoWidth: 1280, readyState: 4,
    isConnected: true, closest: (sel) => sel === ".kinobalancer" ? kb : null,
    parentElement: frameBox, setAttribute() {}, removeAttribute() {}, hasAttribute: () => false,
  };

  const clicked = [];
  const makeGroup = (texts, activeIdx, prefix) => {
    const arr = [];
    texts.forEach((t, idx) => {
      const btn = makeEl("button", { width: 100, height: 32 }, {
        classes: idx === activeIdx ? ["btn", "active"] : ["btn"],
        text: t,
        onClick() {
          clicked.push(prefix + idx);
          arr.forEach((b) => b.classList.remove("active"));
          btn.classList.add("active");
        },
      });
      arr.push(btn);
    });
    return arr;
  };
  const filmBtns = makeGroup(["Фильм 1", "Фильм 2", "Фильм 3"], 1, "f");
  const playerBtns = makeGroup(["Плеер 1", "Плеер 2"], 0, "p");

  filmBtns.forEach((b) => filmsBox.appendChild(b));
  playerBtns.forEach((b) => playersBox.appendChild(b));
  frameBox.appendChild(iframe);
  kb.appendChild(playersBox);
  kb.appendChild(frameBox);
  kb.appendChild(filmsBox);
  body.appendChild(h1);
  body.appendChild(kb);
  docEl.appendChild(head);
  docEl.appendChild(body);

  const allNodes = [docEl, head, body, h1, kb, playersBox, frameBox, filmsBox, iframe, ...filmBtns, ...playerBtns];
  const timers = [];
  const win = { addEventListener() {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src-tauri/src/cinema.js"), "utf8"), {
    window: win, parent: win, innerWidth: 1200, innerHeight: 800,
    crypto: { randomUUID: () => "abc123" },
    getComputedStyle: () => ({ display: "block", visibility: "visible" }),
    setInterval: (fn) => { timers.push(fn); return timers.length; },
    clearInterval: () => {},
    document: {
      documentElement: docEl,
      head,
      body,
      createElement: (tag) => makeEl(tag, { width: 0, height: 0 }),
      querySelectorAll: (sel) => docEl.querySelectorAll(sel),
      querySelector: (sel) => docEl.querySelector(sel),
      addEventListener() {},
    },
  });

  const snap1 = win.__bhCinema.snapshot();
  assert.equal(kb.getAttribute("data-bh-player-root"), "1");
  assert.equal(snap1.pick, "f=1,p=0");
  assert.equal(snap1.video.title, "Фильм 2");
  const countAfterFirst = setCount;
  // Повторный snapshot при том же плеере не должен сбрасывать/переставлять атрибуты
  win.__bhCinema.snapshot();
  assert.equal(setCount, countAfterFirst);

  assert.equal(win.__bhCinema.applyPick("f=2,p=1"), true);
  // Первый тик нажимает фильм 2, второй тик — плеер 1
  for (const fn of timers) fn();
  assert.deepEqual(clicked, ["f2", "p1"]);
  assert.equal(win.__bhCinema.snapshot().pick, "f=2,p=1");
  assert.equal(win.__bhCinema.read().title, "Фильм 3");
});
