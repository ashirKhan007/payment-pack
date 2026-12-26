# Payment pack

[![CI](https://github.com/ashirKhan007/payment-pack/actions/workflows/ci.yml/badge.svg)](https://github.com/ashirKhan007/payment-pack/actions/workflows/ci.yml)

Ali is at a shop with no cash, and the mobile data has just run out. Ali scans the shop's QR code and gets "No internet".

This project is a working sample of a fix a mobile carrier could offer: for Rs 100 a month, payment services stay reachable after the normal data is finished. Everything else stays off.

![Ali's phone on the left, the shopkeeper's on the right](docs/demo.gif)

The recording ([full speed](docs/demo.mp4)) comes from CI. Two browsers go online only through two simulated phones on a real open source 5G core, and Ali's browser scans the code from a camera picture.

**This is a lab sample, not a service.** The phones, people, money and shop are made up, and no real bank or wallet is involved.

## How it works

```mermaid
flowchart LR
  Ali[Ali's phone] --> UPF
  Shop[Shop's phone] --> UPF
  subgraph Core[5G core: Open5GS]
    UPF[User plane + gate]
  end
  UPF -- normal data --> Net[Internet]
  UPF -- payment pack --> Wallet
  UPF <-- "how much may this phone use?" --> Carrier
  Wallet -- "switch the pack on" --> Carrier
```

| Part | What it does |
|---|---|
| [`src/gate`](src/gate) | Sits next to the user plane, counts every phone's traffic and stops it when nothing is left. Uses nftables, so limits are enforced in the kernel. |
| [`src/carrier`](src/carrier) | Knows who has how much data and which packs are on. Hands out data in small portions. |
| [`src/wallet`](src/wallet) | Bills, payments and pack orders on a double-entry ledger. |
| [`web`](web) | Ali's app, the shop's till and a screen that shows what the network is doing. |

TypeScript on Node.js 24, PostgreSQL and React. Open5GS and UERANSIM run in Kubernetes.

![What the network sees after Ali's data has run out](docs/network.png)

## What happens when things go wrong

Tests cover the money side, against a real PostgreSQL:

- Ten taps on Pay at the same moment take the money once, and all ten get the same answer.
- If the carrier does not confirm the pack, it is cancelled first and only then refunded, once.
- An order continues after the wallet stops right after taking the money.

CI then breaks the running lab. These are the results of [one run](https://github.com/ashirKhan007/payment-pack/actions/runs/51899697111):

| What we broke | What happened |
|---|---|
| Played a 60 MB film with 10 MB left | It stopped after 9.82 MB of film, 10.00 MB counted with overhead |
| Killed the gate | 15 of 15 payment checks worked, internet stayed off |
| Took the charging function down | Payments worked, and internet stopped after the 1.88 MB already handed out. That use was counted afterwards |
| Restarted Ali's phone | It came back with a new address, the pack still on and the data still used up |

### The bug only the lab found

Ali's app said "No internet", Ali closed it, and the shop cancelled the bill. When the data came back, Rs 250 left the account anyway. The phone's network had kept the request and delivered it late.

Now both ways of giving up reach the server. A cancelled bill refuses payment, and the app settles every payment that got no answer as soon as it is online again. The demo above shows the message.

## Standards it follows

- **3GPP TS 32.291**, Nchf_ConvergedCharging: how the gate asks for data and reports use, over HTTP/2. A [test](test/protocol.test.ts) checks a full session against the Release 18 schema.
- **EMVCo merchant-presented QR**: the format of the shop's code, with this project's own identifiers.
- **RFC 9457** for errors, and the `Idempotency-Key` header for every request that moves money.

## Run it

Tests need Node.js 24 and PostgreSQL:

```bash
npm ci
TEST_DATABASE_URL=postgres://user:password@localhost:5432/postgres npm test
```

The lab needs Linux, Docker, [kind](https://kind.sigs.k8s.io), kubectl, Helm, jq, ffmpeg and Chrome:

```bash
kind create cluster
npm ci && bash lab/up.sh
bash lab/connect.sh node lab/demo.ts
```

## Limits

- **The gate stands beside the core, not inside it.** Open5GS has no 5G charging yet, so the gate plays that part of the session function. [Work on it](https://github.com/open5gs/open5gs/pull/5074) is under way there.
- **Only part of the charging standard is used**: volume, two kinds of traffic, one user plane, IPv4. The services find each other by name and share one token. A real core uses its service registry, TLS and OAuth 2.0.
- **Payment services are recognised by address and port.** Real banking apps use many changing addresses and also need name lookups. A carrier would have to agree the list with each bank.
- **The QR code is not a Raast code.** It has the same kind of structure but would not scan in a real app.
- **It cannot be sold as it is.** That needs an agreement with a carrier, or a licence.

## Credits

The 5G core is [Open5GS](https://github.com/open5gs/open5gs), the radio and phones are [UERANSIM](https://github.com/aligungr/UERANSIM), and the Helm charts are from [Gradiant](https://github.com/Gradiant/5g-charts). The 3GPP schemas come from [jdegre/5GC_APIs](https://github.com/jdegre/5GC_APIs).

Built with AI-assisted development. [MIT licence](LICENSE).
