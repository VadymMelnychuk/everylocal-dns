# everylocal-dns

[English](README.md)

Локальні імена на кшталт `photos.local`, які однаково працюють удома й поза домом через Tailscale. Керуються з однієї вебсторінки.

Один контейнер на маленькій машині, що працює постійно (Raspberry Pi, Orange Pi, NAS), робить три речі:

| Де ти | Хто відповідає на `photos.local` |
|---|---|
| Вдома | mDNS, порт 5353. Роутер і пристрої не чіпаємо |
| Поза домом, Tailscale увімкнений | звичайний DNS-сервер, порт 53, через split DNS Tailscale |
| В обох випадках | проксі на порту 80 за іменем знаходить потрібний застосунок, тож порт в адресі не потрібен |

Імена інших пристроїв домашньої мережі, як-от `homeassistant.local`, теж працюють через Tailscale: сервіс сам питає їх по mDNS.

Вебінтерфейс українською й англійською, з вбудованою довідкою.

## Що потрібно

- Linux з Docker і Docker Compose. Потрібна мережа хоста, тому з Docker Desktop на Windows чи macOS mDNS у домашню мережу не вийде.
- Вільні порти на LAN-адресі машини: 53 (DNS, UDP і TCP) і 80 (проксі). Порт 5353 ділиться з avahi, якщо він є.
- Для доступу поза домом: Tailscale на цій машині в ролі subnet router.

## Запуск

1. Візьми код і задай LAN-адресу машини:

   ```bash
   git clone https://github.com/VadymMelnychuk/everylocal-dns.git
   cd everylocal-dns
   cp .env.example .env    # задай LAN_IP, наприклад 192.168.1.2
   ```

   Без `LAN_IP` сервіс бере перший невіртуальний інтерфейс.

2. Перевір, що порти 53 і 80 вільні:

   ```bash
   sudo ss -lntup '( sport = :53 or sport = :80 )'
   ```

   `127.0.0.53:53` від systemd-resolved не заважає. Будь-що на `0.0.0.0:53` чи `0.0.0.0:80` заважає. На багатьох образах для одноплатників це `dnsmasq`; якщо на машині ним ніщо не користується, вимкни його: `sudo systemctl disable --now dnsmasq`.
   Якщо 80 зайнятий і звільнити його не можна, постав інший `HTTP_PORT`, тоді імена відкриватимуться з портом.

3. Запусти:

   ```bash
   docker compose up -d --build
   docker compose logs
   ```

4. Якщо увімкнений UFW (контейнер працює в мережі хоста, тому правила на нього діють):

   ```bash
   sudo ufw allow from 192.168.1.0/24 to any port 80 proto tcp
   sudo ufw allow from 192.168.1.0/24 to any port 53
   sudo ufw allow from 192.168.1.0/24 to any port 5353 proto udp
   ```

5. Відкрий <http://dns.local> (або `http://<LAN_IP>`) і додай ім'я.

## Сайт чи пристрій

Кожне ім'я має один із двох типів:

- **Сайт, без порту.** Ім'я веде на цю машину, а проксі на порту 80 пересилає запит на вказану адресу й порт. `photos` → `192.168.1.20:8080` відкривається як `http://photos.local`. Лише HTTP.
- **Пристрій, лише IP.** Ім'я веде прямо на IP, як запис у hosts. Проксі не бере участі, тож працюють HTTPS, SSH, SMB і будь-що інше. Нестандартний порт пишеш сам: `https://nas.local:8443`.

Застосунок, який сам говорить HTTPS, додавай як пристрій.

## Tailscale, один раз

mDNS через Tailscale не проходить, тому клієнти поза домом питають DNS-сервер на `LAN_IP`.

1. На цій машині роздай домашню підмережу в tailnet і схвали маршрут в адмін-консолі (Machines → Edit route settings):

   ```bash
   sudo tailscale set --advertise-routes=192.168.1.0/24
   ```

2. Адмін-консоль → DNS → Nameservers → Add nameserver → Custom:
   - адреса: твій `LAN_IP`
   - Restrict to domain: увімкнено
   - домен: `local`

3. На Linux-клієнтах: `sudo tailscale set --accept-routes`. Інші системи приймають маршрути самі.

4. Вимкни й увімкни Tailscale на клієнті.

Запасний варіант: додай так само домен `lan`. Кожне ім'я працюватиме і як `photos.lan`, але лише через Tailscale.

## Перевірка

```bash
dig @192.168.1.2 photos.local        # DNS-сервер живий
dig @192.168.1.2 local SOA           # має бути відповідь: без неї Apple не питає DNS про .local
avahi-resolve -4 -n photos.local     # mDNS вдома
```

Через Tailscale на macOS: `dscacheutil -q host -a name photos.local`, на Windows: `Resolve-DnsName photos.local`.

## Налаштування

У файлі `.env` поруч із `docker-compose.yml`:

| Змінна | Типово | Що це |
|---|---|---|
| `LAN_IP` | перший невіртуальний інтерфейс | адреса машини в домашній мережі |
| `HTTP_PORT` | `80` | порт проксі й інтерфейсу |
| `UI_NAME` | `dns` | інтерфейс відкривається на `http://<UI_NAME>.local` |
| `ALT_DOMAIN` | `lan` | додатковий домен лише для звичайного DNS; порожньо = вимкнено |
| `UI_PASSWORD` | порожньо | пароль до інтерфейсу (HTTP Basic, ім'я користувача будь-яке) |

## Обмеження

- Через проксі лише HTTP: на `.local` публічний сертифікат не видають. Застосунки з власним HTTPS додавай як пристрій.
- Якщо мережа, з якої ти підключаєшся, має ту саму підмережу, що й дім, маршрути перетнуться і домашні адреси можуть не відкритись.
- Без `UI_PASSWORD` змінювати імена може кожен, хто є в домашній мережі або в tailnet.
- Перевірено на Linux (Orange Pi) з Docker. Клієнтські пристрої поки перевірені лише частково.

## Дані

Імена лежать у томі `data`, файл `names.json`:

```bash
docker compose cp everylocal-dns:/data/names.json .
```

## Розробка

```bash
npm ci && npm test
```

Тести піднімають DNS, проксі й API інтерфейсу на loopback; mDNS там заглушка. Node 22, ES-модулі, без збірки, одна залежність: `dns-packet`.

## Ліцензія

[The Unlicense](LICENSE): суспільне надбання.
