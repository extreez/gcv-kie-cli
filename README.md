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
| `gcv-kie catalog add <docs-url\|slug>` | Добавить одну модель по её странице документации |
| `gcv-kie catalog unset MODEL` | Снять запись, добавленную вручную |
| `gcv-kie catalog disable MODEL` / `enable MODEL` | Запретить или разрешить вызов модели |
| `gcv-kie catalog <list\|show\|refresh\|set\|import>` | Низкоуровневая правка кэша |

`sync` подтягивает всё, что kie.ai отдаёт машинно. Если нужной модели там не
оказалось — это не тупик: `catalog add` прочитает её страницу документации тем
же парсером и добавит слаг, схему параметров, лимиты и цену из живого прайса.
Ни одно значение не вводится руками, поэтому и ошибиться в нём негде.

```bash
gcv-kie catalog add qwen3/pro-text-to-image
```

Модели, добавленные вручную, лежат отдельно от скачанного каталога и переживают
`sync`. Их значения имеют приоритет над скачанными — если kie.ai начнёт
публиковать такую модель сам, `sync` предупредит об этом и предложит
`catalog unset`.

### Отключение моделей

Модель можно выключить — например, чтобы дорогая никогда не попала в подбор, ни
к тебе, ни к агенту:

```bash
gcv-kie catalog disable kling/v2-1-master-text-to-video
```

Выключенная модель пропадает из `models`, `prices` и `pick`, а `estimate` и
`generate` отказываются с ней работать (код выхода 11). Ничего не удаляется:
`catalog show` по-прежнему её показывает, `models --all` выводит вместе с
пометкой `(off)`, `catalog enable` возвращает. Список выключенных лежит в
`~/.gcv/cache/kie/disabled.json` и переживает `sync`.

### Генерация

| Команда | Назначение |
|---|---|
| `gcv-kie estimate --model M [--count N] [--input JSON] [--ref F]... [--video F] [--audio F] [--file FIELD=F]...` | Смета. Денег не тратит |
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
| `--ref URL\|PATH` | Референсная картинка, повторяемый. Локальные пути заливаются автоматически. Ссылка кладётся в поле, которое объявляет сама модель (`limits.refField`) — см. ниже |
| `--video URL\|PATH` | Видео на входе. То же поведение, поле берётся из `limits.inputFiles` |
| `--audio URL\|PATH` | Аудио на входе: липсинк, аватары |
| `--file FIELD=URL\|PATH` | Файл в конкретное поле модели, повторяемый. Три флага выше покрывают главный вход каждого вида; всё остальное из `limits.inputFiles` (конечный кадр, маска, второй референс) адресуется по имени |
| `--count N` | Количество генераций |
| `--out DIR` | Куда скачивать |
| `--no-download` | Не скачивать на этот вызов |
| `--wait` | Ждать завершения |
| `--poll S` | Интервал опроса |
| `--max-cost N` | Отказ при смете выше N кредитов |
| `--idempotency-key K` | Явный ключ защиты от повтора |
| `--force` | Игнорировать защиту от повтора |
| `--run-id ID` | Метка рана для журнала трат |

### Референсы: куда они уходят

У kie.ai нет одного имени для входной картинки. Из 135 моделей 76 принимают
референсы, и называют поле по-разному: `image_url` у 29, `image_urls` у 19,
`input_urls` у 9, `reference_image_urls` у 6, `reference_image` у 5, дальше
`image_input`, `image`, `first_frame_url`, `image_references`.

Знать это наизусть не нужно: `--ref` кладёт ссылки в поле, которое каталог
прочитал из схемы модели.

```bash
gcv-kie catalog show nano-banana-pro --json   # limits.refField: "image_input"
```

```bash
gcv-kie generate --model nano-banana-pro --prompt "..." --ref ./cat.png --dry-run
```

Последняя строка `--dry-run` покажет `references → input.image_input`.

Читать каталог так:

| `refField` | `maxRefs` | Значит |
|---|---|---|
| `"image_input"` | `8` | принимает, не больше восьми |
| `"image_urls"` | `null` | принимает, лимит не объявлен (в таблицах — `1+`) |
| `null` | `null` | не принимает: `--ref` отклоняется с кодом 11 |

Отказ происходит **до** создания задачи. Молча отправить референс в чужое поле
нельзя: kie.ai такую задачу примет, деньги спишет и картинку проигнорирует.

### Все файловые входы: `limits.inputFiles`

`refField` отвечает на вопрос «куда положить референс». Он не отвечает на
вопрос «что вообще эта модель принимает»: у 15 моделей из 135 картиночных
входов **несколько** — конечный кадр перехода, маска, референс персонажа рядом
с правимой картинкой, — и одного имени на это не хватает.

`limits.inputFiles` — полный список, включая картинки. `refField` при этом не
превратился во второй ответ: он **указывает** на запись из этого списка, ту, у
которой `role: "primary"`.

```bash
gcv-kie catalog show bytedance/seedance-2-5 --json
```

```jsonc
"limits": {
  "refField": "reference_image_urls",
  "maxRefs": 4,
  "inputFiles": [
    { "name": "first_frame_url",      "kind": "image", "maxItems": 1, "role": "start-frame" },
    { "name": "last_frame_url",       "kind": "image", "maxItems": 1, "role": "end-frame" },
    { "name": "reference_image_urls", "kind": "image", "maxItems": 4, "role": "primary" }
  ]
}
```

| Поле записи | Значит |
|---|---|
| `kind` | `image`, `video`, `audio` — что туда кладут |
| `maxItems` | число, `null` («несколько, лимит не объявлен») или `1` для одиночного URL |
| `role` | `primary` (туда идёт `--ref`), `mask`, `end-frame`, `start-frame`, `reference` или `null` — роль не распознана, показывайте поле под его именем |

Главный вход каждого вида берут флаги, остальное адресуется по имени:

```bash
gcv-kie generate --model bytedance/seedance-2-5 \
  --prompt "..." \
  --ref ./start.png \
  --file last_frame_url=./end.png \
  --dry-run
# references → input.reference_image_urls
# --file → input.last_frame_url (end-frame)
```

Поля, которого у модели нет, `--file` не создаёт: отказ с кодом 11 **до**
создания задачи, и в тексте отказа перечислено, что модель принимает на самом
деле. Причина та же, что и с референсами: kie.ai принимает лишнее поле, деньги
списывает и файл игнорирует.

#### Видео и аудио

Из 135 моделей 10 принимают видео (`video_url`, `video_urls`, `first_clip_url`)
и 9 — аудио (`audio_url`, `driving_audio_url`).
`volcengine/video-to-video-lip-sync` принимает и то, и другое разом.

```bash
gcv-kie catalog show topaz/video-upscale --json
# limits.inputFiles: [{ "name": "video_url", "kind": "video", "maxItems": 1, "role": null }]

gcv-kie generate --model topaz/video-upscale --video ./clip.mp4 --dry-run
# video → input.video_url
```

`modes` на вопрос «принимает ли модель видео» не отвечает, и это не придирка:
из десяти моделей с видео-входом пять числятся `text-to-video`, три
`image-to-video` и две — `image-to-image`. Больше того, деления «создание /
редактирование» по режиму не существует: `wan/2-7-image-to-video` — модель
создания, и она же принимает ролик для продолжения, в `first_clip_url`.
Признак «принимает видео» — запись с `kind: "video"`, а не режим.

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
| `~/.gcv/cache/kie/catalog.json` | Каталог моделей и цен, целиком перезаписывается при `sync` |
| `~/.gcv/cache/kie/overrides.json` | Модели, добавленные вручную. `sync` их не трогает |
| `~/.gcv/cache/kie/disabled.json` | Выключенные модели. `sync` их не трогает |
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
