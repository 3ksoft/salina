# Salina WebGPU Bench

[Uruchom test automatycznie](https://bench.3ksoft.org/?autorun=1) lub
[wybierz profil i sceny](https://bench.3ksoft.org/). Po teście kliknij **Send report to the author**.
Jeśli silnik nie wystartuje, można wysłać sam raport urządzenia. Download JSON pozwala
wcześniej sprawdzić zawartość. Samo otwarcie strony ani uruchomienie testu nie wysyła raportu.

## Obsługa na pc-kr

Z katalogu głównego Saliny:

```sh
bun packages/bench/scripts/summarize.ts
systemctl --user status salina-bench salina-bench-tunnel
systemctl --user restart salina-bench
journalctl --user -u salina-bench -u salina-bench-tunnel -f
```

Restart serwera przebudowuje stronę. Bun serwuje pliki z dist na 127.0.0.1:5186.
POST /api/bench-report przyjmuje JSON do 2 MiB i ogranicza liczbę prób do 20 na minutę
na adres IP. Raporty trafiają do packages/bench/reports jako osobne pliki oraz devices.jsonl.
Nie są automatycznie usuwane. Dane pochodzą od użytkowników i mogą być nieprawdziwe.

Jednostki systemd i konfiguracja Cloudflare są w config-builder/local_config
(systemd/user i cloudflared). Plik poświadczeń tunelu pozostaje w ~/.cloudflared.
Po instalacji konfiguracji na nowym hoście z poświadczeniami włącz obie usługi:

```sh
systemctl --user enable --now salina-bench salina-bench-tunnel
```

Do pracy lokalnej służy `bun run bench:app` na porcie 5185. Tunel kieruj wyłącznie na 5186.
