# Автоматическая сборка и выкатка (GitHub Actions)

Все сборки и проверки запускаются в одной ветке `main` — отдельные ветки под платформы не нужны.

## Какие workflow есть

| Файл | Когда запускается | Что делает |
|---|---|---|
| [ci.yml](../.github/workflows/ci.yml) | Каждый `push` и PR в `main` | Быстрая проверка на Linux: `npm test`, `npm run build` (`tsc` + Vite), `cargo test` для `server` и `shared` |
| [windows.yml](../.github/workflows/windows.yml) | `push`/PR по файлам клиента и вручную | Проверочная сборка `BrotherHub.exe` (x64, без подписи), артефакт на 14 дней |
| [macos.yml](../.github/workflows/macos.yml) | Только вручную (**Run workflow**) | Проверочная сборка универсального DMG (Apple Silicon + Intel, ad-hoc), артефакт на 14 дней |
| [android.yml](../.github/workflows/android.yml) | Только вручную (**Run workflow**) | Проверочная сборка APK (`both` / `aarch64` / `armv7`), артефакт на 14 дней |
| [release.yml](../.github/workflows/release.yml) | Тег `v*` или вручную с галочками платформ | Собирает выбранные платформы, склеивает `latest.json` и создаёт **черновик** релиза (Draft) на GitHub |
| [server-image.yml](../.github/workflows/server-image.yml) | `push` в `main` (только сборка образа), тег `v*` / `server-v*` и вручную (сборка + выкатка) | Прогоняет тесты, пушит Docker-образ в GHCR и на тегах / по кнопке обновляет контейнер `server` на VPS с проверкой `/health` и откатом |
| [pages.yml](../.github/workflows/pages.yml) | `push` в `main` (`site/**`) и вручную | Публикует страницу приглашения на GitHub Pages |

## Один раз: настройка окружений и секретов в GitHub

В настройках репозитория: **Settings → Environments**.

### 1. Окружение `production` (выкатка сервера)

Добавь секреты в окружение `production`:

| Секрет | Обязателен | Что указать |
|---|---|---|
| `DEPLOY_HOST` | да | IP или домен VPS |
| `DEPLOY_USER` | да | Пользователь SSH |
| `DEPLOY_SSH_KEY` | да | Отдельный приватный SSH-ключ для деплоя (публичную часть добавь в `~/.ssh/authorized_keys` на VPS) |
| `DEPLOY_PATH` | да | Путь к папке `deploy` на сервере (например `/root/BrotherHub/deploy`) |
| `DEPLOY_HEALTH_URL` | нет | Полный адрес проверки, например `https://bw.sokolovds.com/health` (ждёт ответ `ok`) |
| `DEPLOY_PORT` | нет | Порт SSH (по умолчанию `22`) |

Также можно включить **Required reviewers**, если хочется подтверждать выкатку сервера кнопкой прямо в GitHub.

### 2. Окружение `release` (подпись клиентов)

Добавь секреты в окружение `release` (без них сборки всё равно пройдут, но как неподписанные и не попадут в `latest.json`):

| Секрет | Зачем |
|---|---|
| `SERVER_URL` | Необязательный адрес сервера `wss://...` (по умолчанию берётся из кода приложения) |
| `TAURI_SIGNING_PRIVATE_KEY` | Содержимое ключа `~/.tauri/brotherhub.key` для подписи обновлений Windows и macOS |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Пароль к ключу подписи обновлений |
| `ANDROID_KEYSTORE_BASE64` | Релизный keystore Android, закодированный в base64 (`base64 -w0 brotherhub-release.jks`) |
| `ANDROID_STORE_PASSWORD` | Пароль хранилища Android |
| `ANDROID_KEY_ALIAS` | Алиас ключа Android |
| `ANDROID_KEY_PASSWORD` | Пароль ключа Android |

> Репозиторий публичный — никогда не коммить ключи, `release.env`, `deploy/.env` или `keystore.properties` в Git.

## Как выпустить релиз

### Полный релиз (клиенты + сервер)

1. Подними версию в `Cargo.toml`, `Cargo.lock`, `app/package.json`, `app/package-lock.json`, `app/src-tauri/tauri.conf.json` (и при изменении Android — в `app/src-tauri/tauri.android.conf.json`).
2. Отправь коммит в `main` и дождись зелёного **CI**.
3. Поставь и отправь тег:
   ```powershell
   git tag v0.6.3
   git push origin v0.6.3
   ```
4. Автоматически произойдёт:
   - `server-image.yml` протестирует сервер, запушит образ `:v0.6.3` и `:latest`, обновит контейнер `server` на VPS, проверит `/health` (при ошибке сам откатится на прошлый тег).
   - `release.yml` соберёт Windows, macOS и Android, соберёт `latest.json` и создаст **черновик релиза** `v0.6.3`.
5. Проверь файлы в черновике релиза и нажми **Publish release**.

### Пересобрать только одну платформу

Открой **Actions → Релиз BrotherHub → Run workflow**, оставь галочку только на нужной платформе (например, только `windows`) и запусти. Если релиз с таким тегом уже существует, файлы обновятся через `--clobber`.

### Выкатить только сервер

- По тегу `server-v<версия>` (например `server-v0.6.3`) — клиенты не пересобираются.
- Или вручную: **Actions → Образ сервера → Run workflow** (флажок `deploy = true`).

> Обычный `push` в `main` только собирает образ с тегами `:<sha>` и `:main`, не трогает `:latest` и не перезапускает живой сервер, чтобы не сбрасывать активные комнаты.

## Откат сервера

В [docker-compose.yml](../deploy/docker-compose.yml) образ задаётся через переменную `SERVER_TAG`. Чтобы вручную откатиться на предыдущую версию на VPS:

```bash
cd /путь/к/BrotherHub/deploy
# в .env задай SERVER_TAG=v0.6.2 (или нужный SHA)
docker compose pull server && docker compose up -d server
```
