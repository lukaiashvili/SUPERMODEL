# ARGUS-ის აღდგენა სხვა კომპიუტერზე

ეს არქივი შეიცავს ყველა საიდუმლო მონაცემს. არ ატვირთო საჯარო ადგილას და გახსნილი ასლი მუშაობის შემდეგ წაშალე.

## 1. დააყენე პროგრამები

- [Node.js](https://nodejs.org) 22 ან უფრო ახალი
- [PostgreSQL](https://www.postgresql.org/download/windows/) 18 ან უფრო ახალი
- [Git for Windows](https://git-scm.com/download/win). მის გარეშე კოდი აღდგება, მაგრამ ისტორიის გარეშე.

## 2. გახსენი ZIP

Windows Explorer-ის „Extract All“ AES-256 არქივს შეიძლება ვერ ხსნიდეს. გახსენი PowerShell იმ საქაღალდეში, სადაც ZIP დევს, და გაუშვი (სახელი შეცვალე შენით):

```powershell
mkdir ARGUS-unpacked
tar -xf ARGUS_BACKUP_2026-12-22_v0.1.0.zip -C ARGUS-unpacked
tar -xf ARGUS-unpacked\ARGUS_BACKUP_CONTENTS.zip -C ARGUS-unpacked
```

პირველი `tar` პაროლს მოგთხოვს. მეორე პაროლის გარეშე იხსნება. ამის ნაცვლად შეგიძლია 7-Zip გამოიყენო: ჯერ გარე ZIP გახსენი, მერე შიდა.

## 3. აღადგინე

გახსნილ საქაღალდეში ორჯერ დააწკაპუნე `restore.cmd`-ზე. სხვა ადგილას აღსადგენად:

```powershell
.\ARGUS-unpacked\restore.cmd D:\ARGUS
```

სკრიპტი:

1. ამოწმებს ყველა ფაილის checksum-ს;
2. ქმნის ახალ ლოკალურ PostgreSQL-ს (`127.0.0.1`, port 5544) და ტვირთავს ბაზას;
3. ადარებს ყველა ცხრილს, sequence-ს, index-ს, constraint-ს, view-ს, function-სა და trigger-ს Production-ის მდგომარეობას Backup-ის მომენტში;
4. აღადგენს კოდს Git history-ით და აწყობს საიტს.

ბოლოს გაუშვი `START-ARGUS.cmd` და გახსენი http://localhost:4000. ბაზის გასაჩერებლად არის `STOP-DATABASE.cmd`. ახალი `ADMIN_TOKEN` წერია `SUPERMODEL\.env`-ში.

## Production დაცულია

აღდგენილი საიტი იყენებს მხოლოდ ლოკალურ `DATABASE_URL`-ს. Production-ის მნიშვნელობები `secrets` საქაღალდეშია და მათ არცერთი პროგრამა ავტომატურად არ კითხულობს. **ნუ ჩასვამ Production-ის `DATABASE_URL`-ს ლოკალურ `.env`-ში:** `npm start` მიგრაციებს თვითონ უშვებს.

## რა სად დევს

| საქაღალდე | შიგთავსი |
| --- | --- |
| `manifest.json`, `SHA256SUMS` | თარიღი, commit, მიგრაციები, რაოდენობები, checksum-ები |
| `database/argus.dump` | სრული ბაზა (`pg_dump`, custom format) |
| `database/migrations` | ყველა SQL migration |
| `code/argus.bundle` | კოდი სრული Git history-ით, ყველა branch |
| `code/source.zip` | იგივე კოდი Git-ის გარეშე |
| `code/uncommitted` | ცვლილებები, რომლებიც ჯერ commit-ში არ იყო (თუ იყო) |
| `secrets/local` | ამ კომპიუტერის `.env` ფაილები |
| `secrets/railway` | Railway-ის ყველა სერვისის ცვლადები |
| `config` | Railway პროექტის აღწერა |
| `extras` | დამატებითი სკრიპტები, რომლებიც რეპოზიტორიაში არ არის |

## თუ Railway-ც თავიდან გჭირდება

1. Railway-ზე შექმენი ახალი პროექტი, PostgreSQL 18 და სერვისი ამ კოდიდან.
2. ახალ, ცარიელ ბაზაში ჩატვირთე dump. მისამართი აიღე ახალი პროექტიდან და არა `secrets`-იდან:

   ```powershell
   pg_restore --exit-on-error --no-owner --no-privileges -d "ახალი-ბაზის-მისამართი" database\argus.dump
   ```

3. სერვისს დაუმატე ცვლადები `secrets/railway`-ს მიხედვით. `RAILWAY_`-ით დაწყებულებს Railway თვითონ ქმნის. `DATABASE_URL`, bucket-ის გასაღებები და `POSTGRES_PASSWORD` ახალი იქნება.
4. `fa-cron`-ის start command არის `npm run cron`, განრიგი `0 */6 * * *`.
