# Resume analyser

A resume bank and job-matching app for CEGIS People & Culture.

- Reads PDF and Word resumes into searchable profiles.
- Maps different wordings of the same skill to one common skill, and shows the tool behind it, such as *Data visualisation → Power BI, Tableau*.
- Suggests skills implied by experience, with their scale and source line, such as *Team leadership → largest team: 8*.
- Ranks candidates for a job description, without reading names.

## How the app is built: five layers

| Layer | What it is here | Files |
|---|---|---|
| Frontend | The pages people use: match a job, resume bank, compare, admin | `public/index.html`, `public/app.js` |
| API | The URLs the frontend calls, such as `/api/profiles` and `/api/resumes`, each checking who is signed in and their role | `server.js` |
| Business logic | The skill list, resume and job-description parsing, and the scoring. The same file runs in the browser and on the server | `public/engine.js`, `src/parse.js` |
| Database | PostgreSQL: users, sign-in sessions, profiles with their original files, openings, activity log | `migrations/001_init.sql`, `src/db.js` |
| Infrastructure | A container that runs the app, plus a database, on your laptop or in the cloud | `Dockerfile`, `docker-compose.yml`, `render.yaml` |

How a request flows: **browser → API (checks sign-in and role) → business logic → database → back to the browser.**

## Roles

| Role | Can do |
|---|---|
| Admin | Everything, plus add and deactivate users, reset passwords, see the activity log, remove the sample set |
| Recruiter | Upload resumes, match, save openings, export, download originals, delete profiles |
| Viewer (e.g. hiring manager) | See shortlists and profiles. **Names and file names are never sent to them** by the server |

---

## Option A: run it on one computer (about 15 minutes)

You need **Docker Desktop**, from docker.com. If your laptop is managed, IT may need to install it.

1. Unzip this folder.
2. Copy `.env.example` to a new file named `.env`. Set `ADMIN_EMAIL`, `ADMIN_PASSWORD` (10 or more characters) and `DB_PASSWORD`.
3. Open a terminal in the folder and run:
   ```
   docker compose up -d
   ```
4. Open **http://localhost:3000** and sign in with your admin email and password. You'll be asked to set a new password.
5. Go to **Admin** to add colleagues.

Other people can reach it only if your computer is on the same network and IT allows it. For a proper shared link, use Option B.

To stop the app: `docker compose down`. Your data stays in the database until you run `docker compose down -v`.

## Option B: put it online with Render (about 30 minutes, no server to manage)

1. **Put the code on GitHub.** Create a free account at github.com, then a **new private repository**. Use **Add file → Upload files** and drag in everything in this folder except `node_modules` and `.env`. Commit.
2. **Create the app on Render.** Create an account at render.com and sign in with GitHub. Choose **New → Blueprint** and pick your repository. Render reads `render.yaml` and creates both the database and the web app.
3. When asked, enter **ADMIN_EMAIL** and **ADMIN_PASSWORD**.
4. Wait for the deploy to finish, usually 3 to 5 minutes. Render gives you a link such as `https://resume-analyser.onrender.com`. Open it and sign in.

**Before relying on it, note the free-plan limits:**
- The free database **expires after 30 days**.
- The free web app sleeps when idle, so the first load after a quiet spell takes 30 to 60 seconds.

For ongoing use, switch both to paid plans in Render.

- **Region:** the blueprint uses **Singapore**, Render's nearest region to India. If candidate data must stay in India, the same container runs on any cloud with an India region (AWS Mumbai, Azure Central India, Google Cloud Mumbai). IT would set that up, using the `Dockerfile` as is.
- **Your own address:** to use something like `resumes.cegis.org`, add a custom domain in Render, then have IT add the DNS record Render shows you.

## Option C: no server at all

`dist/resume-analyser.html` is the same app as one file. Open it in a browser, or drag it onto **app.netlify.com/drop** to get a public link.

It has no sign-in, and uploads stay in each person's own browser. Use it for demos and synthetic data only.

---

## Settings (`.env` locally, Environment in Render)

| Setting | What it does | Default |
|---|---|---|
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Creates the first admin, only when there are no users yet | — |
| `SEED_SAMPLES` | Loads the 50 synthetic sample resumes | `true` in examples |
| `RETENTION_DAYS` | Deletes uploaded resumes automatically after this many days (`0` = never) | 365 |
| `SESSION_HOURS` | How long a sign-in lasts | 12 |
| `MAX_FILE_MB` | Largest resume file accepted | 5 |
| `NODE_ENV` | Set to `production` when served over HTTPS | — |

## Changing the skill list

Skills, their synonyms and the tools under each are at the top of `public/engine.js`:
- **`SKILLS`:** the patterns that count as each skill.
- **`TOOLMAP`:** which tools belong to which skill.

After a change, run the tests below. To refresh the sample bank, run `node tools/build-seed.js <folder of sample resumes>`.

## Tests

```
npm install
npm test                                        # business logic: skills, tools, team size, rankings, blind scoring
BASE_URL=http://localhost:3000 ADMIN_EMAIL=… ADMIN_PASSWORD=… npm test -- api   # also the API and roles, on a running app
```

Run the API tests after you've set your own admin password.

## Before real candidate resumes go in

- [ ] Set `SEED_SAMPLES=false` and remove the sample set (**Resume bank → Remove sample set**, admins only)
- [ ] Agree a retention period and set `RETENTION_DAYS`
- [ ] Get data-protection sign-off: a notice to candidates, a retention period and deletion on request
- [ ] Have IT review hosting, region, backups (paid Render databases include them) and access
- [ ] Use the score to decide who to read closely, never to reject automatically. Check shortlists for patterns from time to time

## What's in the folder

```
server.js              API: sign-in, roles, profiles, uploads, openings, users, activity log
src/db.js              database connection and migrations
src/parse.js           reads PDF/Word/TXT into text, then into a profile
public/engine.js       business logic: skill list, tools, parsing, scoring
public/index.html      page layout and styles
public/app.js          page behaviour (server mode, or local mode for the single file)
public/jds.js          three example job descriptions
migrations/            database tables
seed/bank.json         50 synthetic sample profiles
tools/                 scripts to rebuild the sample bank and the single-file version
test/run.js            tests
dist/                  single-file version
Dockerfile, docker-compose.yml, render.yaml, .env.example
```
