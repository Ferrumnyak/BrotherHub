# Подготовка Windows к разработке

Всё ставится один раз. Команды выполнять в PowerShell.

## 1. Инструменты сборки C++ (нужны компилятору Rust)

```powershell
winget install --id Microsoft.VisualStudio.2022.BuildTools --override "--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
```

Установка займёт 10–20 минут и несколько гигабайт.

## 2. Rust

```powershell
winget install --id Rustlang.Rustup
```

Закрой и снова открой PowerShell, затем проверь:

```powershell
rustup default stable-msvc
cargo --version
```

## 3. Node.js (для интерфейса)

```powershell
winget install --id OpenJS.NodeJS.LTS
```

Перезапусти PowerShell и проверь: `node --version`.

Разреши PowerShell запускать скрипты (иначе `npm` выдаст ошибку
«выполнение сценариев отключено в этой системе»):

```powershell
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
```

## 4. Плеер mpv и yt-dlp

Через [Scoop](https://scoop.sh):

```powershell
irm get.scoop.sh | iex
scoop bucket add extras
scoop install mpv yt-dlp
```

Проверь: `mpv --version`. yt-dlp нужен для ссылок на YouTube, VK Видео, Rutube.

Если mpv лежит в другом месте, укажи путь к нему переменной окружения
`BROTHERWATCH_MPV` (например, `C:\Tools\mpv\mpv.exe`).

Можно ничего не ставить: если mpv или yt-dlp не найдутся, приложение при
запуске покажет экран «Готовлю плеер» и скачает их само (как у друзей) —
но только когда в `app/src-tauri/player-pack.json` уже вписан адрес архива
(см. `docs/BUILD-INSTALLER.md`).

## 5. Голосовой сервер LiveKit (для проверки голоса на своём ПК)

1. Открой https://github.com/livekit/livekit/releases и в последнем релизе
   скачай архив `livekit_<версия>_windows_amd64.zip`.
2. Распакуй `livekit-server.exe` в удобную папку, например `C:\Tools\livekit`.
3. Запускай его в отдельном окне PowerShell:

   ```powershell
   C:\Tools\livekit\livekit-server.exe --dev --bind 127.0.0.1
   ```

   `--dev` — режим разработки с готовыми ключами (`devkey` / `secret`),
   `--bind 127.0.0.1` — доступен только с этого ПК. Если Windows спросит
   про доступ в сеть — разреши только для частных сетей.

## 6. WebView2

Уже встроен в Windows 10 и 11, ставить не нужно.

## 7. (Удобно) редактор

VS Code с расширениями **rust-analyzer** и **Tauri**.

---

# Запуск в режиме разработки

Нужны два окна PowerShell, оба в папке проекта.

**Окно 1 — сервер:**

```powershell
cargo run -p brotherwatch-server -- --dev
```

`--dev` включает голос через локальный LiveKit (см. раздел 5). Без LiveKit
сервер тоже работает, просто без голоса.

Чтобы проверить вход по паролю:

```powershell
$env:BROTHERWATCH_PASSWORD = "придумай-пароль"
cargo run -p brotherwatch-server -- --dev
```

**Окно 2 — приложение:**

```powershell
cd app
$env:VITE_DEFAULT_SERVER = "ws://127.0.0.1:8080"
npm ci             # при первой установке и после изменений package-lock.json
npm run tauri dev
```

Первая сборка идёт долго (5–10 минут), дальше — секунды.

В окне приложения открой «Сервер и пароль», проверь адрес
`ws://127.0.0.1:8080`, введи ник и войди.

**Как проверить чат вдвоём.** Войди со второго устройства под другим именем.
На нём укажи адрес компьютера с сервером в локальной сети. На компьютере
повторный запуск приложения открывает уже запущенное окно. Для проверки
нескольких клиентов на одном ПК есть тесты в `server/tests/rooms.rs`.

> `target\debug\brotherwatch.exe` — отладочная сборка: интерфейс она берёт
> у `npm run tauri dev`, поэтому без него не откроется. Самостоятельный exe —
> после `npm run tauri build` (см. ниже).

**Как проверить голос.** Для двух устройств нужен доступный им обоим LiveKit.
Задай `LIVEKIT_URL`, `LIVEKIT_API_KEY` и `LIVEKIT_API_SECRET` на сервере.
Адрес `127.0.0.1` подходит только на одном компьютере. Чтобы избежать эха,
пользуйся наушниками.


**Как проверить синхронизацию.** Войди с двух устройств в одну комнату.
У ведущего нажми «Открыть файл», на втором устройстве выбери тот же файл.
Пауза и перемотка в плеере ведущего должны повториться во втором плеере.

# Тесты

```powershell
cargo test --locked --workspace
npm.cmd --prefix app test
npm.cmd --prefix app run build
```

Тесты сервера поднимают настоящий сервер на свободном порту и проверяют
вход, чат, права ведущего, исключение, пароль, возвращение после обрыва
связи и защиту от флуда. Тесты приложения (`cargo test -p brotherwatch`)
проверяют расчёт синхронизации и вспомогательные функции.

# Сборка установщика

```powershell
cd app
npm run tauri build
```

Готовый установщик появится в `target\release\bundle\nsis\`.
