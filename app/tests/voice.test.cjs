// Изолированные проверки без настоящей комнаты, микрофона и захвата экрана.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const livekit = require("livekit-client");

function load(file, imports = {}, globals = {}) {
  const src = fs.readFileSync(path.join(__dirname, "../src", file), "utf8");
  const js = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  const run = new Function("require", "exports", ...Object.keys(globals), js);
  run((id) => {
    assert.ok(Object.hasOwn(imports, id), "Неизвестный модуль " + id);
    return imports[id];
  }, exports, ...Object.values(globals));
  return exports;
}

test("Переписки не смешивают черновики, цитаты и непрочитанные сообщения", () => {
  const { updateThreads } = load("chatSession.ts");
  const reply = { name: "Ира", text: "Уже можно заходить?" };
  let state = new Map();
  const apply = action => { state = updateThreads(state, action); };
  apply({ type: "edit", peer: null, patch: { text: "Для всех" } });
  apply({ type: "edit", peer: 3, patch: { reply } });
  apply({ type: "edit", peer: 3, patch: { text: "Привет!\nДа" } });
  for (const peer of [3, 3, null, 2]) apply({ type: "incoming", peer });
  assert.equal(state.get(3).unread, 2);
  apply({ type: "read", peer: 3 });
  assert.deepEqual(state.get(3), { draft: { text: "Привет!\nДа", reply }, unread: 0 });
  assert.deepEqual(state.get(null), { draft: { text: "Для всех", reply: null }, unread: 1 });
  apply({ type: "left", peer: 3 });
  assert.equal(state.has(3), false);
  assert.equal(state.get(2).unread, 1);
  apply({ type: "resume", members: new Set([1, 4]) });
  assert.deepEqual([...state.keys()], [null]);
  apply({ type: "reset" });
  assert.equal(state.size, 0);
});

test("Поздний результат отправки не стирает новый текст или черновик из другой комнаты", () => {
  const { updateThreads, MAX_MESSAGE } = load("chatSession.ts");
  const edit = text => ({ type: "edit", peer: 2, patch: { text } });
  let state = updateThreads(new Map(), edit("Привет"));
  const first = { type: "sent", peer: 2, draft: state.get(2).draft };
  state = updateThreads(state, edit("Тут?"));
  assert.equal(updateThreads(state, first), state);
  assert.equal(updateThreads(state, edit("а".repeat(MAX_MESSAGE + 1))), state);
  state = updateThreads(state, { type: "reset" });
  state = updateThreads(state, edit("Привет"));
  assert.equal(updateThreads(state, first), state);
  const second = { type: "sent", peer: 2, draft: state.get(2).draft };
  assert.equal(updateThreads(state, second).size, 0);
});

test("Раскладка и боковые модификаторы при назначении", () => {
  const { virtualKey } = load("hotkey.ts");
  for (const [code, keyCode, expected] of [
    ["ControlRight", 17, 163], ["ControlLeft", 17, 162],
    ["AltRight", 18, 165], ["ShiftRight", 16, 161],
    ["KeyV", 1052, 86], ["Space", 32, 32], ["F8", 119, 119], ["Unidentified", 0, null],
  ]) assert.equal(virtualKey({ code, keyCode }), expected);
});

test("Задержка Push-to-Talk хранится в целых миллисекундах от 0 до 2000", () => {
  const { normalizePttDelay } = load("hotkey.ts");
  for (const [ms, expected] of [
    [0, 0], [205, 205], [250.8, 251], [2000, 2000], [2400, 2000],
    [-1, 0], [NaN, 0], [Infinity, 0],
  ]) assert.equal(normalizePttDelay(ms), expected);
});

test("Статус участника учитывает отключение звука и устаревшие сигналы речи", () => {
  const { memberStatus } = load("memberStatus.ts");
  const person = { id: 2, online: true, mic: true, in_voice: true, status: "Отошёл" };
  assert.equal(memberStatus(person, new Set()).state, "listening");
  for (const [changes, state] of [
    [{}, "speaking"], [{ mic: false }, "muted"], [{ deaf: true, mic: false }, "deaf"],
    [{ in_voice: false }, "chat"], [{ online: false }, "offline"],
  ]) {
    assert.equal(memberStatus({ ...person, ...changes }, new Set(["2"])).state, state);
  }
});

test("Автоматический цвет аватара стабилен при смене регистра и пробелах", () => {
  const { avatarTint } = load("memberStatus.ts");
  assert.match(avatarTint("Алиса"), /^#[0-9a-f]{6}$/);
  assert.equal(avatarTint("Алиса"), avatarTint("  АЛИСА "));
  assert.notEqual(avatarTint("Александр"), avatarTint("Алиса"));
});

test("Локальная история имеет срок, предел на комнату и общий предел", () => {
  const { pruneHistory } = load("chatHistory.ts");
  const now = 1_000_000_000;
  const messages = Array.from({ length: 205 }, (_, i) => ({ at: now - 205 + i, text: String(i) }));
  const result = pruneHistory([{room:"a", messages}, {room:"b", messages:[{at:0, text:"истекло"}]}], now);
  assert.equal(result.length, 1);
  assert.equal(result[0].messages.length, 200);
  assert.equal(result[0].messages[0].text, "5");
  const many = Array.from({length:15}, (_,i) => ({room:String(i), messages}));
  assert.equal(pruneHistory(many, now).length, 8);
});

function setup() {
  const { Track, RoomEvent } = livekit;
  const handlers = {}, calls = [], volumes = new Map(), offers = [];
  const publications = new Map([Track.Source.Microphone, Track.Source.ScreenShare,
    Track.Source.ScreenShareAudio, Track.Source.Camera].map((source) => [source, {
      source, isDesired: false, setSubscribed(flag) { this.isDesired = flag; },
    }]));
  const peer = {
    identity: "2", trackPublications: publications, getTrackPublication: (key) => publications.get(key),
    volumeMap: volumes, setVolume: livekit.RemoteParticipant.prototype.setVolume,
  };
  const localParticipant = { identity: "1", async setMicrophoneEnabled(on) { calls.push(on); } };
  class Room {
    remoteParticipants = new Map([["2", peer]]);
    localParticipant = localParticipant;
    on(name, fn) { handlers[name] = fn; }
    async connect(_url, _token, opts) { assert.equal(opts.autoSubscribe, false); }
    async startAudio() {}
    async disconnect() {}
  }
  const nop = () => {};
  const document = { addEventListener: nop, removeEventListener: nop, hidden: false };
  const { VoiceClient } = load("voice.ts", {
    "livekit-client": { ...livekit, Room }, "./tv": { isTv: () => false },
    "./noise": {}, "./remoteMic": {}, "@tauri-apps/api/core": {},
  }, { document, window: { setInterval: () => 1, clearInterval: nop } });
  const client = new VoiceClient({
    onOffer: (...args) => offers.push(args), onStatus: nop, onNetwork: nop,
    onSpeakers: nop, onScreenShare: nop, onLocalScreenShare: nop, onMicError: nop,
  });
  return { client, calls, volumes, offers, publications, localParticipant,
    refresh: () => handlers[RoomEvent.TrackUnpublished]() };
}

test("Микрофон подключается сразу, видео и его звук только по кнопке", async () => {
  const { client, offers, publications, refresh } = setup();
  const { Microphone, ScreenShare, ScreenShareAudio, Camera } = livekit.Track.Source;
  await client.connect("local", "mock");
  assert.deepEqual(offers.at(-1), ["2", false]);
  assert.equal(publications.get(Microphone).isDesired, true);
  for (const source of [ScreenShare, ScreenShareAudio, Camera]) assert.equal(publications.get(source).isDesired, false);
  client.watchScreen(true);
  assert.equal(publications.get(ScreenShare).isDesired, true);
  assert.equal(publications.get(ScreenShareAudio).isDesired, true);
  assert.equal(publications.get(Camera).isDesired, false);
  client.watchScreen(false);
  assert.equal(publications.get(ScreenShareAudio).isDesired, false);
  assert.equal(publications.get(ScreenShare).isDesired, false);
  client.watchScreen(true);
  publications.delete(ScreenShare);
  refresh();
  assert.deepEqual(offers.at(-1), [null, false]);
  assert.equal(publications.get(ScreenShareAudio).isDesired, false);
  await client.disconnect();
});

test("Выключение звука глушит обе дорожки, уровни восстанавливаются отдельно", async () => {
  const {client, volumes} = setup();
  await client.connect("local", "mock");
  client.setVolume("2", 0.6);
  client.setShareVolume(0.35);
  client.setDeafened(true);
  assert.deepEqual([...volumes.values()], [0, 0]);
  client.setDeafened(false);
  assert.deepEqual([...volumes.values()], [0.6, 0.35]);
  await client.disconnect();
});

test("Отпускание PTT во время запроса разрешения не оставляет микрофон включённым", async () => {
  const { client, localParticipant, calls } = setup();
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  localParticipant.setMicrophoneEnabled = async (on) => {
    if (on) await pending;
    calls.push(on);
  };
  await client.connect("local", "mock");
  const press = client.setMic(true);
  await Promise.resolve();
  const stop = client.setMic(false);
  release();
  await Promise.all([press, stop]);
  assert.deepEqual(calls, [true, false]);
  await client.disconnect();
});
