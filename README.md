# gcv-kie

CLI для генерации изображений, видео и музыки через [kie.ai](https://kie.ai) с
контролем расходов: смета до запуска, жёсткие лимиты, журнал трат.

```bash
npm install -g gcv-kie
gcv-kie init
gcv-kie generate --model google/nano-banana --prompt "ginger cat in a spacesuit" --wait --max-cost 20
```

Требуется Node ≥ 20. Интерфейс CLI — английский.

---

## Зачем

Генерация стоит денег, а API списывает их в момент создания задачи — до того,
как станет ясно, что результат вообще получится. Отсюда четыре вещи, которых нет
в голом HTTP-клиенте:

- **Смета до запуска.** Цены берутся из каталога, собранного с самого сервиса.
  Цены нет — команда так и говорит, а не подставляет догадку
- **Предохранители.** `--max-cost` отклоняет запуск при превышении, баланс
  проверяется до создания задачи, лимиты модели — до отправки
- **Защита от повтора.** Одинаковый вызов в пределах суток не создаёт вторую
  задачу и не списывает деньги дважды
- **Журнал трат.** Каждая задача с оценкой и фактом, отчёты по периодам и моделям

Плюс машинный интерфейс: один JSON-конверт в stdout, поток событий в stderr,
стабильные коды выхода — CLI пригоден как исполнитель для скриптов и агентов.

---

## Установка

```bash
npm install -g gcv-kie
```

Разово, без установки:

```bash
npx gcv-kie doctor
```

Из исходников — [INSTALL.md](INSTALL.md).

### Ключ доступа

Берётся на https://kie.ai/api-key

```bash
gcv-kie auth set sk-your-key
```

Порядок поиска ключа:

```
--api-key → .env проекта → KIE_API_KEY → ~/.gcv/config.json
```

`gcv-kie auth show` печатает источник и маску (`sk-1…9f2c`). Значение не
выводится нигде, включая `--verbose`.

### Первичная настройка

```bash
gcv-kie init
```

Проверяет ключ, собирает каталог моделей и цен, выводит курс кредита к доллару.
В неинтерактивной среде ничего не спрашивает — печатает, чего не хватает.

---

## Команды

### Настройка

| Команда | Назначение |
|---|---|
| `gcv-kie init [--api-key K] [--yes]` | Мастер настройки: ключ, каталог, курс |
| `gcv-kie auth <set\|show\|test\|clear> [key]` | Ключ: задать, показать источник, проверить, удалить |
| `gcv-kie config <get\|set\|path> [path] [value]` | Базовый URL, курс, путь скачивания |
| `gcv-kie doctor` | Ключ, связь, каталог, курс |

### Каталог и цены

| Команда | Назначение |
|---|---|
| `gcv-kie sync [--timeout S] [--force]` | Обновить каталог из источников kie.ai |
| `gcv-kie models [--type T] [--search TEXT] [--sort price\|name] [--limit N]` | Список моделей с ценами и лимитами |
| `gcv-kie prices [MODEL] [--type T] [--limit N]` | Все ценовые варианты и доплаты |
| `gcv-kie schema MODEL [--raw]` | Поля `input`, допустимые значения, обязательность |
| `gcv-kie pick <image\|video\|audio> [--quality draft\|good\|best] [--budget N] [--refs N]` | Подбор модели под задачу и бюджет |
| `gcv-kie catalog <list\|show\|refresh\|set\|import>` | Низкоуровневая правка кэша |

### Генерация

| Команда | Назначение |
|---|---|
| `gcv-kie estimate --model M [--count N] [--input JSON] [--ref F]...` | Смета. Денег не тратит |
| `gcv-kie generate --model M --prompt T [...]` | **Единственная платная команда** |
| `gcv-kie status TASK_ID` | Состояние задачи |
| `gcv-kie wait TASK_ID [--poll S] [--wait-timeout S]` | Дождаться завершения |
| `gcv-kie download TASK_ID [--out DIR]` | Скачать результат готовой задачи |
| `gcv-kie upload FILE [FILE...]` | Залить файл, получить URL для референса |
| `gcv-kie cancel TASK_ID` | Не поддерживается kie.ai, возвращает код 9 |

### Деньги

| Команда | Назначение |
|---|---|
| `gcv-kie balance` | Остаток на счету |
| `gcv-kie jobs [--limit N] [--run-id ID] [--failed]` | Последние задачи и чем кончились |
| `gcv-kie spend [--since ISO-DATE] [--run-id ID] [--by-model]` | Отчёт по тратам |

### Прочее

| Команда | Назначение |
|---|---|
| `gcv-kie version` | Версия CLI и контракта |
| `gcv-kie help [COMMAND]` | Справка. С аргументом — подробно, с примерами |

Псевдонимы: `run`→`generate`, `credits`→`balance`, `ledger`→`spend`,
`setup`→`init`, `key`→`auth`, `recommend`→`pick`, `refresh`→`sync`.

### Глобальные флаги

| Флаг | Смысл |
|---|---|
| `--json` | Машинный вывод. Работает у всех команд |
| `--quiet` | Без прогресса |
| `--verbose` | Диагностика в stderr |
| `--api-key K` | Ключ явно, минуя прочие источники |
| `--timeout S` | Таймаут запроса, секунды |
| `--no-color` | Без ANSI |
| `--dry-run` | Всё посчитать, денег не тратить, в сеть не ходить |

### Флаги `generate`

| Флаг | Смысл |
|---|---|
| `--model ID` | Обязателен |
| `--prompt TEXT` | Текст запроса |
| `--input JSON\|@file` | Параметры модели, мержатся поверх `--prompt` |
| `--ref URL\|PATH` | Референс, повторяемый. Локальные пути заливаются автоматически |
| `--count N` | Количество генераций |
| `--out DIR` | Куда скачивать |
| `--no-download` | Не скачивать на этот вызов |
| `--wait` | Ждать завершения |
| `--poll S` | Интервал опроса |
| `--max-cost N` | Отказ при смете выше N кредитов |
| `--idempotency-key K` | Явный ключ защиты от повтора |
| `--force` | Игнорировать защиту от повтора |
| `--run-id ID` | Метка рана для журнала трат |

---

## Работа с ценами

Каталог собирается машинно из трёх источников kie.ai: прайс-эндпоинт, реестр
страниц моделей и OpenAPI каждой модели.

```bash
gcv-kie sync
```

Занимает около минуты. Цены обновляются целиком всегда; схемы моделей
кэшируются на 30 дней, поэтому повторные запуски быстрее. `--force` сбрасывает
кэш схем.

Курс кредита к доллару выводится из самих данных прайса. Что не удалось
сопоставить — попадает в поля `unmatched` и `failed` вывода `--json`.

### Цена-диапазон

У части моделей стоимость зависит от разрешения или наличия видео на входе.
Каталог хранит обе границы:

```
qwen3/pro-text-to-image × 4 = 25.6–48 credits  ≈ $0.128–$0.24
```

`--max-cost` и проверка баланса считают по **верхней** границе.

Диапазон часто сводится к точному числу — передайте в `estimate` те же
параметры, что пойдут в `generate`:

```bash
gcv-kie estimate --model qwen3/pro-text-to-image --count 4 --input '{"resolution":"2K"}'
```

Признак успеха — `priceBasis: "exact"` и пометка `[exact]`. Если сузить не
удалось, но помогло бы конкретное поле, оно будет названо в `missingFields`.

### Модель без цены

`estimate` возвращает `known: false`. Смета не строится — это осознанный отказ
угадывать. Варианты: `gcv-kie sync` или другая модель.

---

## Скачивание результатов

Включено по умолчанию: kie.ai хранит файлы ограниченное время. Порядок выбора
пути:

| | |
|---|---|
| `--out DIR` | Явный путь, всегда побеждает |
| `gcv-kie config set download.dir <path>` | Свой путь постоянно |
| `~/.gcv/output` | Умолчание, создаётся автоматически |
| `--no-download` | Пропустить на один вызов |
| `gcv-kie config set download.enabled false` | Отключить постоянно |

Выбранный путь всегда виден в ответе — поле `meta.output`. Имя файла содержит
метку времени, повторная генерация не перезаписывает предыдущую.

---

## Машинный интерфейс

```bash
gcv-kie generate --model z-image --prompt "cat" --wait --json
```

- **stdout** — ровно один конверт `{ok, contract, provider, command, data, meta}`
- **stderr** — NDJSON-события: `submitted`, `progress`, `succeeded`,
  `downloaded`, `failed`
- **код выхода** — по нему принимается решение, не по тексту

| Код | `error.code` | Значение |
|---|---|---|
| 0 | — | Успех |
| 2 | `USAGE` | Ошибка аргументов |
| 3 | `AUTH` | Ключа нет или отклонён |
| 4 | `INSUFFICIENT_FUNDS` | Не хватает средств |
| 5 | `PROVIDER_ERROR` | Сбой сервиса, смотрите `retryable` |
| 6 | `TIMEOUT` | Таймаут |
| 7 | `JOB_FAILED` | Генерация упала, деньги списаны |
| 8 | `NETWORK` | Сеть недоступна |
| 9 | `NOT_SUPPORTED` | Операция не поддерживается сервисом |
| 10 | `BUDGET_EXCEEDED` | Смета выше `--max-cost` |
| 11 | `VALIDATION` | Не прошла проверка параметров, деньги не потрачены |

Полная спецификация — [docs/CLI-CONTRACT.md](docs/CLI-CONTRACT.md).

---

## Файлы на диске

| Путь | Что |
|---|---|
| `~/.gcv/config.json` | Конфиг, права 600 |
| `~/.gcv/cache/kie/catalog.json` | Каталог моделей и цен |
| `~/.gcv/ledger.jsonl` | Журнал трат, только дозапись |
| `~/.gcv/idempotency.json` | Карта ключ → taskId |
| `~/.gcv/output/` | Результаты по умолчанию |

Расположение переопределяется переменной `GCV_HOME`.

---

## Использование как библиотеки

```js
import { catalog, generate } from 'gcv-kie';

const est = generate.estimate({ model: 'z-image', count: 4 });
if (est.known && est.estCreditsMax < 100) {
  await generate.generate(apiKey, {
    model: 'z-image', prompt: '...', out: './out', wait: true, maxCostCredits: 100,
  });
}
```

Экспортируются `config`, `api`, `catalog`, `generate`, `ledger`.

---

## Доработка под себя

Пакет публикуется с исходниками — ни сборки, ни минификации. Можно править
прямо в `node_modules`, но правильнее так:

```bash
git clone https://github.com/extreez/gcv-kie-cli.git
cd gcv-kie-cli
npm link
```

`npm link` подменяет глобальную команду `gcv-kie` вашей копией; правки
применяются сразу. Вернуть официальную версию: `npm unlink -g gcv-kie && npm install -g gcv-kie`.

Что где лежит:

| Файл | За что отвечает |
|---|---|
| `bin/gcv-kie.mjs` | Разбор аргументов и вывод. Логики нет |
| `src/api.mjs` | HTTP-вызовы kie.ai |
| `src/registry.mjs` | Сборка каталога, сопоставление цен, сведение диапазона |
| `src/catalog.mjs` | Кэш моделей и цен |
| `src/generate.mjs` | Preflight, смета, запуск, опрос, скачивание |
| `src/ledger.mjs` | Журнал трат и защита от повтора |
| `src/config.mjs` | Конфиг и резолв ключа |
| `src/help.mjs` | Тексты справки |

Проверить, что ничего не сломано, — бесплатно и без ключа:

```bash
node bin/gcv-kie.mjs doctor --json
node bin/gcv-kie.mjs generate --model <любая> --prompt x --count 2 --dry-run --json
```

Полный прогон соответствия контракту — скриптом `verify-contract.mjs` из
репозитория [gcv](https://github.com/extreez/gcv).

Правки, полезные не только вам, — присылайте
[issue или PR](https://github.com/extreez/gcv-kie-cli/issues). Единственное
жёсткое требование к изменениям: команда `generate` остаётся единственной, что
тратит деньги, а предохранители не отключаются ради удобства.

---

## Смежные инструменты

| Инструмент | Назначение |
|---|---|
| [gcv-kie-mcp](https://github.com/extreez/MCP-KIE) | Те же операции как MCP-сервер, для агентов без терминала |
| [gcv-creative](https://github.com/extreez/gcv-creative) | Скиллы поверх этого CLI: пайплайн от брифа до галереи |
| [gcv](https://github.com/extreez/gcv) | Генератор такого же CLI под другие сервисы |

---

MIT © Leonid Kamenik
