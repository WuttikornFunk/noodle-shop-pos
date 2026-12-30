# noodle-shop-pos

A web app for a small noodle shop: guests order by scanning a QR code on the table, the kitchen sees the order live, and staff take payment and issue the receipt.

![The manager's monthly overview on a computer, with the guest's menu on a phone in front of it](docs/images/hero.webp)

> This is a portfolio demo. The shop Sen Uan Khao Uan (เส้นอ้วนข้าวอ้วน) and all sales, costs and staff names in it are made up. It is not in use at a real shop. The app's screens are in Thai. **Staff access available on request.**
>
> **[Open the live demo](https://noodle-pos-demo.wuttikornuptown.workers.dev)** (staff login). To order as a guest, use the website link in this repository's About section.

This repository is a copy without the commit history. The app is developed in a private repository, where 119 pull requests had been merged when this copy was made on 30 December 2026.

## The problem and what the app does

A small shop that takes orders on paper and by shouting loses some of them, adds bills up wrong, and cannot tell afterwards who changed what. This app keeps orders, money and corrections in one place.

- **Guests** scan the QR code on their table, choose options and send the order from their own phone. No app to install, no account.
- **The kitchen** gets each order on one board and moves it from new to cooking to done.
- **Waiters** see every open table, order for a guest or for takeaway, cancel with a reason, and take cash or a PromptPay transfer.
- **Guests get a receipt** as a private link once the bill is paid.
- **The manager** sees sales, costs and profit by day, month or year, changes prices, switches dishes off, and exports a day as CSV.
- **Corrections stay visible.** Orders and payments are cancelled with a reason, a person and a time. They are not deleted.

## Screens

All screenshots were taken on a local machine with made-up data. The dishes, the logo and the cartoon character are drawings made for this project.

| Guest: menu | Guest: choosing options | Kitchen |
|---|---|---|
| ![Guest menu on a phone, with drawn pictures of the dishes, prices and category tabs](docs/images/customer-menu-mobile.webp) | ![Dish page on a phone, where the guest picks the size, noodles and extras](docs/images/customer-dish-mobile.webp) | ![Kitchen board on a phone, with order cards showing the table, dishes and notes](docs/images/kitchen-mobile.webp) |

| Waiter | Manager: overview | Manager: menu |
|---|---|---|
| ![Waiter page on a phone, listing open tables with their totals and kitchen status](docs/images/waiter-mobile.webp) | ![Overview on a phone, with a switch for day, month and year above the sales and profit figures](docs/images/overview-mobile.webp) | ![Menu management on a phone, with prices, costs and on/off switches](docs/images/menu-admin-mobile.webp) |

**On a computer**

![Kitchen board on a wide screen, with several order cards side by side](docs/images/kitchen-desktop.webp)

![Waiter page on a wide screen, with open tables on the left and the bill of one table on the right](docs/images/waiter-desktop.webp)

![Menu management on a wide screen, with prices, costs and on/off switches](docs/images/menu-admin-desktop.webp)

## Architecture

The site is static files. All rules about prices, rights and order states live in Postgres functions, and the browser reaches them through Supabase.

```mermaid
flowchart TB
  subgraph Browser["Browser: one React app"]
    G["Guest<br/>no login"]
    S["Kitchen, waiter, manager<br/>login"]
  end
  CF["Cloudflare Workers<br/>static files and security headers"]
  subgraph SB["Supabase"]
    AU["Auth"]
    API["PostgREST"]
    RT["Realtime"]
    subgraph PG["Postgres"]
      FN["Functions<br/>prices, orders, payments, reports"]
      TB[("Tables<br/>row level security")]
    end
  end
  CF -->|"HTML, JS, CSS"| Browser
  S -->|"email and password"| AU
  G -->|"table token as an argument"| API
  S -->|"signed-in session"| API
  API --> FN --> TB
  API -->|"menu, read only"| TB
  TB -->|"signal: something changed"| RT
  RT --> S
```

From scan to receipt:

```mermaid
sequenceDiagram
  actor G as Guest
  participant DB as Database
  actor K as Kitchen
  actor W as Waiter
  G->>DB: open the table link from the QR code
  DB-->>G: menu and prices
  G->>DB: price this cart
  DB-->>G: line prices and total
  G->>DB: send order (table token, request id)
  Note over DB: check the options, set the prices, open a bill or add to it
  DB-->>G: order accepted
  DB-->>K: signal, the board loads again
  DB-->>W: signal, the new order is shown
  K->>DB: cooking, then done
  W->>DB: take payment (method, the total on screen)
  Note over DB: refuse if the total has changed since
  DB-->>W: bill paid, change to give back
  G->>DB: open the bill
  DB-->>G: link to the receipt
```

## Engineering highlights

**1. Money is computed in one place.**
Prices worked out in the browser can be tampered with, and two copies of the rules drift apart. Every price, total and amount of change comes from Postgres functions, and the browser only displays it. A unit test parses the source and fails when arithmetic touches a money value outside a short, explained allowlist.
[price_line](supabase/migrations/20261114041623_price_line.sql) · [bill_total](supabase/migrations/20261114070200_bill_total.sql) · [the guard test](tests/unit/money-guard.test.ts)

**2. Rights are granted function by function, and tested as a list.**
Hiding a page does not protect data. Row level security is on for every public table, new objects open to nobody by default, and each function is granted to named roles. One test compares the real database with a written allowlist. Another calls each function as every role.
[explicit grants](supabase/migrations/20261228100000_explicit_grants.sql) · [catalog test](supabase/tests/database/35_permissions_catalog_test.sql) · [role matrix test](supabase/tests/database/36_permissions_matrix_test.sql)

**3. Sending an order twice does not make two orders.**
On a weak connection the answer can be lost after the order was saved. Each send carries a request id that the database remembers, so a retry gets the first order back. The id is reused only for exactly the same cart, and survives a page reload.
[pending-request.ts](src/customer/pending-request.ts) · [send-order.ts](src/customer/send-order.ts) · [customer_place_order](supabase/migrations/20261115130000_customer_place_order.sql)

**4. Realtime is only a signal.**
Messages get lost when a phone sleeps or the Wi-Fi drops. A Realtime event therefore carries no order content. It tells the screen to load again. The screen also loads on reconnect, when the tab becomes visible, when the network returns, and every 30 seconds.
[connect-live.ts](src/live/connect-live.ts) · [its tests](src/live/connect-live.test.ts)

**5. An unknown cost is not zero.**
Counting a missing ingredient cost as 0 makes profit look better than it is. Sales of dishes without a cost are shown separately and stay out of the profit. Net profit is empty until all of the month's expenses have been entered. The reports of a day, a month and a year follow the same rules, and a period that is not over says so next to its comparison.
[month report](supabase/migrations/20261229110000_manager_report.sql) · [day and year reports](supabase/migrations/20261230100000_report_periods.sql) · [month tests](supabase/tests/database/42_report_test.sql) · [day and year tests](supabase/tests/database/44_report_periods_test.sql)

**6. Table links are treated as keys, under a strict CSP.**
Whoever has a table link can order. The token is 128 random bits, cannot be read from its table through the API, and can be replaced. The site sends no referrer and does not cache these pages. The content security policy allows no inline scripts or styles, and a browser suite uses the built site under the same headers.
[table tokens](supabase/migrations/20261115043412_table_tokens.sql) · [_headers](public/_headers) · [CSP suite](tests/e2e-csp/csp.e2e.ts)

**7. A demo cannot pass for the real shop, or the other way round.**
The database address decides the mode, so there is no switch to forget. A demo draws a payment QR only for agreed fake numbers, and real mode refuses those numbers. The app will not open under the fictional brand on the real database. The script that clears the demo data checks for a demo mark before it touches a row.
[mode.ts](src/demo/mode.ts) · [recipient.ts](src/demo/recipient.ts) · [reset.sql](supabase/demo/reset.sql)

## Tech stack

- **Web:** React 19, TypeScript 7, React Router 8, Vite 8, plain CSS
- **Backend:** Supabase (Postgres, Auth, PostgREST, Realtime), with the logic in SQL and PL/pgSQL
- **Hosting:** Cloudflare Workers static assets, with no Worker script
- **Tests:** Vitest, pgTAP, Playwright, GitHub Actions

```
src/customer     guest pages: menu, dish, cart, bill, receipt
src/kitchen      kitchen board
src/waiter       tables, orders for guests, payment
src/manager      day, month and year reports, menu management, CSV export
src/live         Realtime connection and recovery
src/demo         demo mode
supabase/        migrations, database tests, demo data
tests/           unit, integration and browser tests
SPEC.md          specification of the invented shop (in Thai)
docs/            development and deployment guides, screen designs (in Thai)
```

## Quick start

You need Node 24.12.0 and Docker Desktop.

```
npm ci
npm run db:start
npm run db:reset
npm run dev:users
npm run dev
```

Create `.env` from `.env.example` before `dev:users`. The [development guide](docs/development.md) (in Thai) explains each value, the local test accounts and every command. Deployment is in [deploy-demo.md](docs/deploy-demo.md) (in Thai).

## Tests

Results of a full run on one Windows development machine on 30 December 2026:

| Suite | What it checks | Result | Time | Runs in CI |
|---|---|---|---|---|
| `npm test` | logic, components, repository rules | 2,489 passed | 52 s | yes |
| `npm run test:db` | database functions, rights and constraints (pgTAP) | 2,758 passed | 33 s | yes |
| `npm run test:integration` | the client against a full local Supabase | 133 passed | 69 s | yes |
| `npm run test:e2e` | whole flows in Chromium | 286 passed | 25 min | no, local only |
| `npm run test:csp` | the built site under the enforced CSP | 6 passed | 1.7 min | no, local only |

CI also runs lint, type checking and the build on every pull request.

## Known limits

- It has not been used in a real shop.
- Phone testing is partial. On 30 December 2026 these passed by hand on an iPhone, on the demo site: opening the menu and swiping between categories, ordering, opening a receipt by scanning its code, the manager's bottom bar with all five buttons, and the price editing sheet. Android has not been tested, and a full round through every screen on a phone has not been completed. The browser suites use Chromium only.
- The app needs a connection. An order cannot be placed offline.
- New-order alerts work only while the staff page is open. There are no push notifications.
- A transfer is confirmed by a person. The app does not check with the bank.
- Undoing a payment is done with SQL. There is no screen for it yet.
- The Supabase free plan has no automatic backups. The daily CSV export is a record and cannot restore the system.
- A photographed table link works until its token is replaced, and there is no screen for that yet.

## What comes next

1. Test on an Android phone, and finish a full round on both kinds of phone.
2. Before any real use: the owner reads all the money code line by line, a scan of the real payment QR, a backup decision, and a trial next to paper orders.
3. Later phases in the [specification](SPEC.md): delivery orders, opening and closing the cash drawer, and manager approval for cancellations.

## License

No license has been chosen for this project yet, so none is granted for its own code and pictures. Third-party parts keep their own licenses.

### Third-party licenses

The fonts (Kanit and Sarabun, SIL Open Font License 1.1) and the packages built into the site are listed with their full license texts in [licenses.txt](public/licenses.txt), which is published with the site.
