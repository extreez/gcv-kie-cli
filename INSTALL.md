# Установка

Требуется Node ≥ 20 (проверено на 20 и 22, Linux и Windows).

---

## 1. Пакет

### Глобально

```bash
npm install -g gcv-kie
```

```bash
gcv-kie doctor
```

### Без установки

```bash
npx gcv-kie doctor
```

Годится, чтобы попробовать. Для постоянной работы медленнее — `npx` каждый раз
проверяет реестр.

### Из исходников

```bash
git clone https://github.com/extreez/gcv-kie-cli.git
```

```bash
cd gcv-kie-cli && npm link
```

Команда `gcv-kie` становится доступна везде и указывает на вашу копию — правки
применяются сразу. Снять: `npm unlink -g gcv-kie`.

### Из тарбола

```bash
npm pack
```

```bash
npm install -g ./gcv-kie-0.1.0.tgz
```

Полезно, чтобы перенести конкретную версию на машину без доступа к реестру.

---

## 2. Ключ доступа

Берётся на https://kie.ai/api-key

Выберите **один** способ. Приоритет — сверху вниз.

**В проекте.** Ключ не попадает в глобальный конфиг и не разделяется между
проектами:

```bash
echo "KIE_API_KEY=sk-your-key" >> .env
```

Шаблон — [.env.example](.env.example). Файл `.env` уже в `.gitignore`.

**В окружении.** Для CI и разовых сессий:

```bash
export KIE_API_KEY=sk-your-key
```

**Глобально.** Файл создаётся с правами 600:

```bash
gcv-kie auth set sk-your-key
```

Проверить, что подхватилось:

```bash
gcv-kie auth show
```

Печатается только источник и маска. Само значение не выводится нигде.

---

## 3. Каталог моделей

```bash
gcv-kie init
```

Делает всё сразу: проверяет ключ, собирает каталог, выводит курс кредита к
доллару из данных прайса.

Отдельно только каталог:

```bash
gcv-kie sync
```

Первый запуск — около минуты. Повторные быстрее: цены обновляются целиком
всегда, схемы моделей переиспользуются из кэша 30 дней.

Без каталога не работают `estimate`, `pick`, `schema` и preflight-проверки в
`generate`.

---

## 4. Проверка

```bash
gcv-kie doctor --json
```

Все пункты `ok: true` — готово.

Бесплатная репетиция, без обращения к платному API:

```bash
gcv-kie generate --model z-image --prompt "test" --count 2 --dry-run --json
```

Первая реальная генерация:

```bash
gcv-kie generate --model z-image --prompt "test image, blue circle" --wait --max-cost 50
```

`--max-cost` здесь не формальность: это первый расход, и предохранитель не даст
промахнуться на порядок.

---

## 5. Настройки

```bash
gcv-kie config get
```

Ключи маскируются. Что стоит знать:

| Ключ | Смысл |
|---|---|
| `providers.kie.apiKey` | Ключ доступа |
| `providers.kie.creditUsd` | Курс кредита к доллару. Заполняется `sync` автоматически |
| `providers.kie.baseUrl` | Базовый URL API |
| `download.dir` | Постоянный путь скачивания вместо `~/.gcv/output` |
| `download.enabled` | `false` — не скачивать результаты |

```bash
gcv-kie config set download.dir ~/Pictures/gcv
```

```bash
gcv-kie config path
```

Расположение всех файлов переопределяется переменной `GCV_HOME` — удобно для
изоляции в CI:

```bash
GCV_HOME=/tmp/gcv-ci gcv-kie doctor --json
```

---

## 6. Обновление и удаление

```bash
npm update -g gcv-kie
```

```bash
npm uninstall -g gcv-kie
```

Данные при удалении пакета остаются:

```bash
rm -rf ~/.gcv
```

`~/.gcv/ledger.jsonl` — журнал трат. Сохраните его до удаления, если нужен для
отчётности.

---

## Диагностика

| Симптом | Причина и решение |
|---|---|
| `gcv-kie: command not found` | Пакет не установлен глобально или каталог npm не в `PATH`. Проверьте `npm bin -g` |
| `doctor`: ключ не найден | Задайте одним из способов раздела 2, затем `gcv-kie auth show` |
| `doctor`: каталог пуст | `gcv-kie sync` |
| `sync` вернул `degraded: true` | Источник ответил хуже обычного. Прежний каталог сохранён намеренно, повторите позже |
| `estimate` → `known: false` | Цены модели нет в каталоге. `gcv-kie sync` или другая модель |
| Код выхода 11 | Preflight отклонил параметры, деньги не потрачены. Причина в `error.details` |
| Код выхода 10 | Смета выше `--max-cost`. Это сработавший предохранитель |
| Повторный `generate` вернул прежний результат | Сработала защита от двойной оплаты. `--force` создаст новую задачу |
