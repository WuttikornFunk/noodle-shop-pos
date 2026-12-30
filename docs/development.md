# คู่มือตั้งเครื่องและพัฒนา

`noodle-shop-pos`: ระบบสั่งอาหารผ่าน QR และ POS สำหรับร้านก๋วยเตี๋ยวไก่ ภาพรวมของโปรเจกต์อยู่ใน [README.md](../README.md) (ภาษาอังกฤษ)

รหัสในคอมเมนต์ เช่น `T5.2`, `Q3ก`, `C8`, `D3` เป็นเลขงานและเลขข้อตัดสินใจภายในของโปรเจกต์ (`part 2` คือส่วนย่อยของงาน) ใช้จับกลุ่มโค้ดกับเทสต์ของงานเดียวกัน ไม่มีเอกสารแยก ส่วน `SPEC 6.5` คือหัวข้อใน [SPEC.md](../SPEC.md)

## เริ่มต้นใช้งาน

ต้องใช้ Node 24.12.0 (ตาม `.nvmrc`) และ npm

| ทำอะไร | คำสั่ง |
|---|---|
| ติดตั้งแพ็กเกจ | `npm ci` |
| รัน (dev server) | `npm run dev` |
| เทสต์ (ไม่ต้องใช้ Supabase) | `npm test` |
| เทสต์ทำงานจริงกับ Supabase ในเครื่อง (ดู "บัญชีพนักงานและการล็อกอิน") | `npm run test:integration` |
| ตรวจชนิดข้อมูล | `npm run typecheck` |
| บิลด์ | `npm run build` |
| lint | `npm run lint` |
| เทสต์ผ่านเบราว์เซอร์ (ดู "เทสต์ผ่านเบราว์เซอร์") | `npm run test:e2e` |
| ตรวจ CSP กับไฟล์ที่ build แล้ว | `npm run test:csp` |
| สแกนค่าลับในไฟล์และประวัติ git | `npm run secrets:scan` |
| ทำไฟล์ QR ของโต๊ะไว้พิมพ์ (มีลิงก์ลับ เก็บใน `out/` ห้าม commit) | `npm run qr:print` |

CI (`.github/workflows/ci.yml`) รัน 3 งานทุก pull request และทุก push เข้า `main`: `check` (lint, typecheck, test, build), `db-tests` (เทสต์ฐานข้อมูล pgTAP) และ `integration` (เทสต์กับ Supabase เต็มชุดในเครื่องของ CI) ส่วน `test:e2e`, `test:csp` และ `secrets:scan` รันในเครื่องเท่านั้น

เพิ่มหรืออัปเดตแพ็กเกจใน `dependencies` แล้ว `licenses.test.ts` แดง: คัดลอกข้อความจากไฟล์ LICENSE ของแพ็กเกจนั้นไปใส่ใน `public/licenses.txt` (ไฟล์นี้ออกไปกับเว็บ)

ค่าลับเก็บใน `.env` (ไม่เข้า git) ดูตัวอย่างที่ `.env.example`

## ฐานข้อมูลในเครื่อง (Supabase)

ใช้ Supabase CLI ที่ติดตั้งเป็น devDependency (`npx supabase ...`) ไม่ต้องติดตั้ง CLI แยก

**ต้องเปิด Docker Desktop ก่อน** ทุกคำสั่งด้านล่างใช้คอนเทนเนอร์ของ Docker
ครั้งแรกที่ `db:start` จะดาวน์โหลด image หลายตัว ใช้เวลานาน (หลายนาที) ครั้งต่อไปเร็วขึ้น

| ทำอะไร | คำสั่ง |
|---|---|
| เปิดฐานข้อมูลและบริการในเครื่อง | `npm run db:start` |
| ดู URL และคีย์ | `npm run db:status` |
| ล้างแล้วสร้างใหม่จาก `supabase/migrations` + `supabase/seed.sql` | `npm run db:reset` |
| รันเทสต์ฐานข้อมูล (pgTAP ใน `supabase/tests/database/`) | `npm run test:db` |
| ตรวจการเชื่อมต่อด้วยค่าใน `.env` | `npm run db:check` |
| ตรวจว่าปิดการสมัครสมาชิกแล้ว (ต้องได้ `OK`) | `npm run auth:check` |
| สร้างบัญชีพนักงานทดสอบในเครื่อง | `npm run dev:users` |
| ปิด | `npm run db:stop` |

### กติกา migration: ตาราง sequence และฟังก์ชันใหม่ต้อง grant เอง

ตั้งแต่ migration `20261228100000_explicit_grants.sql` สิ่งที่สร้างใหม่ใน schema `public` **ไม่เปิดให้บทบาทใดเองเลย** ทั้ง `anon`, `authenticated` และ `service_role` ค่านี้เท่ากันทั้งในเครื่องและคลาวด์ migration ที่สร้างของใหม่จึงต้อง

1. `grant` ให้ทุกบทบาทที่ใช้ รวม `service_role` เช่น `grant select on public.x to authenticated;` และ `grant all on public.x to service_role;` ตารางที่มีคอลัมน์ `id` แบบ identity ต้อง grant sequence `public.x_id_seq` ด้วยถ้ามีบทบาทใช้เลขลำดับนั้นโดยตรง ส่วนฟังก์ชันใช้ `grant execute`
2. เปิด RLS ทุกตาราง
3. เพิ่มแถวในรายการอนุญาตของ `supabase/tests/database/35_permissions_catalog_test.sql` และแถวเดียวกันใน `supabase/checks/cloud-rights.sql` เทสต์จะล้มถ้าสิทธิ์จริงหรือสองไฟล์นี้ไม่ตรงกัน

หลัง push migration ขึ้นคลาวด์ ให้รัน `supabase/checks/cloud-rights.sql` ใน SQL Editor (อ่านอย่างเดียว) ทุกแถวต้องเป็น `OK` ดู [deploy-demo.md](deploy-demo.md) ข้อ 2.5.1

### สร้าง `.env`

1. คัดลอก `.env.example` เป็น `.env`
2. รัน `npm run db:status` แล้วใส่ค่า
   - `VITE_SUPABASE_URL` = ค่า **Project URL**
   - `VITE_SUPABASE_PUBLISHABLE_KEY` = ค่า **Publishable** (`sb_publishable_...`)
3. รัน `npm run db:check` ต้องได้ `OK` ทุกบรรทัด
4. (ใช้เฉพาะในเครื่อง สำหรับ `dev:users` และ `test:integration`)
   - `SUPABASE_SECRET_KEY` = ค่า **Secret** (`sb_secret_...`) ของเครื่อง จาก `npm run db:status` **ห้ามใส่คีย์ Secret ของโปรเจกต์คลาวด์**
   - `DEV_USER_PASSWORD` = ตั้งเอง เป็นรหัสผ่านของบัญชีทดสอบทุกบัญชี
   - `SUPABASE_DB_URL` = ค่า **DB URL** (`postgresql://...@127.0.0.1:54322/postgres`) ของเครื่อง จาก `npm run db:status` ใช้เฉพาะ `test:integration` (ต่อฐานข้อมูลตรง) เทสต์ไม่ยอมรันถ้า host ไม่ใช่ `localhost` หรือ `127.0.0.1` **ห้ามใส่ URL ฐานข้อมูลของโปรเจกต์คลาวด์**

ห้ามใส่คีย์ **Secret** (`sb_secret_...`) หรือ `service_role` ในตัวแปร `VITE_*` หรือในโค้ดหน้าเว็บ ตัวแปร `VITE_*` ถูกรวมเข้าไฟล์ที่ส่งให้เบราว์เซอร์ (`SUPABASE_SECRET_KEY` ไม่มี `VITE_` จึงไม่ถูกรวม ใช้เฉพาะสคริปต์ Node ในเครื่อง)

### ปิดการสมัครสมาชิก

บัญชีพนักงานสร้างโดยนักพัฒนาเท่านั้น จึงตั้ง `enable_signup = false` ในส่วน `[auth]` ของ `supabase/config.toml`

- `npm run auth:check` ส่งคำขอสมัครสมาชิกด้วยอีเมลทดสอบไปที่ Auth ในเครื่อง ได้ `OK` เมื่อถูกปฏิเสธเพราะปิดการสมัคร ได้ `FAIL` ถ้าสมัครได้ (ถ้าสมัครได้จะมีผู้ใช้ทดสอบค้างอยู่ ให้รัน `npm run db:reset` เพื่อลบ)
- แก้ `config.toml` แล้วต้อง `npm run db:stop` และ `npm run db:start` ใหม่ ค่าจึงมีผล
- **`config.toml` มีผลเฉพาะ Supabase ในเครื่องเท่านั้น** โปรเจกต์บนคลาวด์ต้องปิดการสมัครสมาชิกในแดชบอร์ด Supabase แยกต่างหาก

## บัญชีพนักงานและการล็อกอิน

พนักงานล็อกอินด้วยอีเมล + รหัสผ่าน เครื่องจำการล็อกอินไว้ (โหลดหน้าใหม่แล้วยังล็อกอินอยู่) ไม่มีหน้าสมัครและไม่มีหน้าลืมรหัสผ่าน

| หน้า | ใครเข้าได้ |
|---|---|
| `/kitchen` | ครัว, ผู้จัดการ |
| `/waiter` | เด็กเสิร์ฟ, ผู้จัดการ |
| `/manager` | ผู้จัดการ |

`/` พาไปหน้าแรกของบทบาท (ผู้จัดการไป `/manager`) บทบาทอ่านจาก `my_role()` ในฐานข้อมูลทุกครั้งที่เปิดแอปหรือล็อกอิน การซ่อนหน้าบนเว็บเป็นแค่ความสะดวก ความปลอดภัยจริงคือ RLS ในฐานข้อมูล

### บัญชีจริง (โปรเจกต์คลาวด์)

- นักพัฒนาสร้างในแดชบอร์ด Supabase (Authentication → Users) ตั้งรหัสผ่านตอนสร้าง แล้วเพิ่มแถวในตาราง `staff` (บทบาท, ชื่อที่แสดง)
- ลืมรหัสผ่าน: นักพัฒนารีเซ็ตในแดชบอร์ด ระบบไม่ส่งอีเมล
- ปิดบัญชี: ตั้ง `active = false` ในแถว `staff` มีผลทันที
- **รหัสผ่านผู้จัดการต้องยาวกว่าบัญชีอื่น** (ข้อตกลงของคน ระบบไม่ได้บังคับ)
- ห้ามใช้ `npm run dev:users` กับคลาวด์ (สคริปต์ปฏิเสธเองถ้า URL ไม่ใช่ `localhost`/`127.0.0.1`)

### บัญชีทดสอบในเครื่อง

ต้องตั้ง `SUPABASE_SECRET_KEY` และ `DEV_USER_PASSWORD` ใน `.env` ก่อน (ดู "สร้าง `.env`") แล้วรัน

```
npm run db:reset
npm run dev:users
```

ทุกบัญชีใช้รหัสผ่าน `DEV_USER_PASSWORD` รันซ้ำได้ ไม่สร้างซ้ำ

| อีเมล | บทบาท |
|---|---|
| `noodle-shop+kitchen1@example.com` | ครัว |
| `noodle-shop+kitchen2@example.com` | ครัว |
| `noodle-shop+waiter1@example.com` | เด็กเสิร์ฟ |
| `noodle-shop+manager1@example.com` | ผู้จัดการ |
| `noodle-shop+nostaff@example.com` | ไม่มีแถว `staff` (ล็อกอินได้แต่ใช้ระบบไม่ได้) |
| `noodle-shop+inactive@example.com` | ครัว แต่ `active = false` (ล็อกอินได้แต่ใช้ระบบไม่ได้) |

### เทสต์ทำงานจริงกับ Supabase ในเครื่อง

```
npm run db:reset
npm run dev:users
npm run test:integration
```

ไฟล์ `tests/integration/*.int.test.ts` ใช้ config แยก (`vitest.integration.config.ts`) และไม่อยู่ใน `npm test` ใน CI รันเป็นงาน `integration` แยกต่างหาก ตรวจ: ทุกบัญชีล็อกอินได้และ `my_role()` ถูก, ครัว 2 คนล็อกอินพร้อมกันได้และคนหนึ่งออกแล้วอีกคนยังใช้ได้, รหัสผ่านผิดถูกปฏิเสธ, บัญชีที่ไม่ใช่พนักงาน/ปิดแล้วได้ `my_role()` เป็น null

มีเทสต์ทำงานพร้อมกันด้วย (`order-payment-race.int.test.ts`): เปิดการเชื่อมต่อฐานข้อมูลตรง 2 ชุดด้วยไลบรารี `pg` (`SUPABASE_DB_URL`) ให้ `place_order` กับ `record_payment` แย่งบิลเดียวกัน และรอจนเห็นใน `pg_stat_activity` ว่าอีกฝั่งรอล็อกจริงก่อนไปขั้นถัดไป ตรวจว่ารับเงินก่อนแล้วออเดอร์ใหม่ไปเปิดบิลใหม่ (ไม่เข้าบิลที่จ่ายแล้ว) และสั่งก่อนแล้วการรับเงินได้ `bill_total_changed` แต่ละรอบสร้างโต๊ะทดสอบชื่อใหม่ (`race-...`) เพราะบิลที่ commit แล้วลบไม่ได้ ล้างได้ด้วย `npm run db:reset`

Auth ในเครื่องจำกัดการล็อกอินที่ 30 ครั้งต่อ 5 นาทีต่อ IP (`[auth.rate_limit]` ใน `supabase/config.toml`) เทสต์หนึ่งรอบล็อกอินราว 10 ครั้ง ถ้ารันติดกันหลายรอบแล้วได้ error 429 ให้รอสักครู่

### เทสต์ผ่านเบราว์เซอร์

ใช้ Playwright กับ Chromium ครั้งแรกต้องรัน `npx playwright install chromium` ก่อน

```
npm run db:reset
npm run dev:users
npm run test:e2e
npm run test:csp
```

- `test:e2e` (`playwright.e2e.config.ts`, `tests/e2e/`) เปิด dev server เองและใช้ Supabase ในเครื่อง ระหว่างรันอย่าแก้ไฟล์ใน `src/`
- `test:csp` (`playwright.csp.config.ts`, `tests/e2e-csp/`) เปิดไฟล์ที่ build แล้วพร้อม header จาก `public/_headers` แล้วใช้หน้าเว็บจริงเพื่อตรวจว่า CSP ไม่บล็อกอะไร
- ชุดที่ใช้ฐานข้อมูล (`test:db`, `test:integration`, `test:e2e`, `test:csp`) ใช้ฐานเดียวกัน ให้รันทีละชุด และ `test:db` ต้องรันบนฐานที่เพิ่ง `db:reset`
- รัน `db:reset` และ `dev:users` ใหม่ก่อน `test:e2e` เสมอ ถ้าเพิ่งรัน `test:integration` โต๊ะ `race-...` ที่ค้างอยู่จะทำให้ `tidy-extras-waiter.e2e.ts` ล้ม

หมายเหตุ Windows: ถ้า Vitest ใน Git Bash ขึ้น `Cannot read properties of undefined (reading 'config')` ทุกไฟล์ ให้รันจาก PowerShell หรือ cmd แทน (พบในเครื่องนักพัฒนา ไม่เกิดใน CI)
