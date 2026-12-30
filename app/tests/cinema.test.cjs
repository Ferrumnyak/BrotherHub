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
const { CINEMAS, cinemaDefaultHost, cinemaPage, cinemaRoom, cinemaMedia, shouldSync, positionAt } = cinema;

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

test("Комнате достаётся карточка без параметров, ссылок плеера и фрагмента", () => {
  for (const site of CINEMAS) {
    const input = new URL("/movie/123?session=test#secret", site.home);
    const media = cinemaMedia(site, input.pathname, "  Название | фильма  ");
    assert.equal(media.startsWith("http"), false);
    assert.deepEqual(cinemaRoom(media), {
      site, host: cinemaDefaultHost(site), url: input.origin + "/movie/123", title: "Название фильма",
    });
    const unsafe = cinemaMedia(site, "/a?private=123", "https://host.test/video?key=abc");
    assert.equal(cinemaRoom(unsafe).url, site.home);
    assert.equal(cinemaRoom(unsafe).title, "Видео");
  }
  const lord = CINEMAS[0];
  const mirrorMedia = cinemaMedia(lord, "/?ysclid=myaksw2rwk175506409", "Гарри Поттер", "harry-potteer-lordfilm.ru");
  assert.equal(mirrorMedia, "[LordFilm] Гарри Поттер | harry-potteer-lordfilm.ru/");
  assert.deepEqual(cinemaRoom(mirrorMedia), {
    site: lord, host: "harry-potteer-lordfilm.ru", url: "https://harry-potteer-lordfilm.ru/", title: "Гарри Поттер",
  });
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
