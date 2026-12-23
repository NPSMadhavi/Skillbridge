# Lesson video pipeline: operations runbook

How SkillBridge makes one narrated video per lesson and language, and how to run, test, deploy
and roll it back. Code lives in two repos: **SkillBridge** (this repo) and **llm-model**
(the AI engines on the GPU server, `/opt/ai-platform`).

## How it works

1. **Lecture (SkillBridge).** Each lesson is taught from its own slides, in order, nothing cut
   (`buildLessonSlideSource`). A lesson longer than `LECTURE_SOURCE_CHARS` is split into at most
   `LECTURE_MAX_BEATS` parts at slide boundaries; the model writes 3–5 "beats" (hook, teach,
   watch out, takeaway, check question). Stored on the lesson: `lectureBeats`, `lectureSource`.
2. **Run (SkillBridge, in-process).** `generateAndSyncLessonVideos` sends one engine job per
   lesson: the base language for every lesson first, then the other languages. No Redis or
   BullMQ on the SkillBridge side. The run is durable in the tenant database:
   - `VideoJob` (one per run; lease = `ownerId` + `heartbeatAt`, stale after `VIDEO_JOB_STALL_MS`),
   - `VideoJobTask` (lesson × language: QUEUED / RUNNING / COMPLETED / FAILED / CANCELLED, with the reason),
   - `VideoOutput` (one per finished video: review state `approvalStatus`, `isPublished`, parts, subtitles).

   Claims are serialised per course with a Postgres advisory lock, so two backends on the same
   database never run the same course. A run interrupted by a restart resumes on startup and
   skips videos already made.
3. **Engine (GPU server, through the Gateway with `X-API-Key`).** video-generation (8098, ARQ
   worker `max_jobs=1`) translates the beats (a language whose translation keeps English fails),
   plans the pictures, calls TTS (8092), optionally the avatar (8096), and the renderer (8097).
4. **Render and check.** FFmpeg with NVENC (falls back to libx264 if NVENC fails its probe),
   1920×1080 at 25 fps. Every final video is checked with ffprobe: picture and sound present,
   resolution as requested, length = narration ± (2 s + 3 %), subtitle track present. A video that
   fails is not published; its language is recorded as failed with the reason.
5. **Review and publish.** New videos go live at once, or wait for approval when
   `VIDEO_REQUIRE_APPROVAL=true`. Learners see a video only when it is approved and published.
   Admins use **Admin → Courses → (course) → Manage videos**.

### Lessons and chunks

`services/lessonPlanner.js` cuts a document by topic. The language model only picks the slide (or section) where each
lesson starts and its title, so nothing is dropped or reordered; without the model, lessons are cut by size.
Cover, agenda and thank-you slides belong to a lesson but are not taught. Search chunks are cut inside one lesson.
Limits: `LESSON_*` and `CHUNK_MAX_CHARS` in `.env.example`. Courses made earlier keep their lessons until the document is uploaded again.

### Teacher on screen

The engine draws a teacher beside the pictures (mouth follows the voice, points at each new picture); no GPU model is
needed. `VIDEO_TEACHER=false` in the video-generation service turns it off. The MuseTalk avatar replaces it when used.


## Settings (Backend `.env`; defaults in `config/aiConfig.js`)

| Setting | Default | Meaning |
|---|---|---|
| `VIDEO_LANGUAGES` | `en,te,ta,bn,hi` | Languages made for each lesson |
| `VIDEO_REQUIRE_APPROVAL` | `false` | New videos wait for an admin before learners see them |
| `VIDEO_AVATAR_ENABLED` | `false` | Presenter avatar (MuseTalk); videos are still made if it is not ready |
| `VIDEO_AVATAR_LAYOUT` | `pip` | `pip` keeps the pictures; `avatar_with_slides` / `fullscreen_avatar` use plain slides |
| `LECTURE_STYLE` | `beats-v2` | Changing it makes every lesson rewrite its lecture (and its videos) |
| `LECTURE_SOURCE_CHARS` | `6000` | Size of one lecture part |
| `LECTURE_COVERAGE_MIN_PERCENT` | `30` | Coverage report flags slides below this |

Engine settings (`/opt/ai-platform/engines/video-generation/.env`): `VIDEO_AVATAR_HEALTH_TIMEOUT_SEC` (5),
`VIDEO_AVATAR_SCENE_TIMEOUT_SEC` (600), `VIDEO_AVATAR_MAX_FAILURES` (2),
`VIDEO_DURATION_TOLERANCE_SEC` (2.0), `VIDEO_DURATION_TOLERANCE_PCT` (3).

3D (Blender) and AI-generated clips (diffusion) are not implemented; there is no engine for them.

## Admin API (all require an ADMIN token)

| Method and path | Purpose |
|---|---|
| `GET /api/v1/courses/:id/video-dashboard` | Settings, live run, lesson × language tasks, videos with review state |
| `POST /api/v1/videos/:videoId/review` `{action}` | `approve`, `reject`, `publish`, `unpublish` |
| `POST /api/v1/courses/:id/videos/cancel` | Stop the run (videos made so far are kept) |
| `POST /api/v1/courses/:id/videos/retry-failed` | Make again only the failed lesson × language videos |
| `POST /api/v1/courses/:id/video-projects` | Start a run (`{languages, lessonIds}` optional) |
| `GET /api/v1/courses/:id/video-coverage` | How much of each slide the lecture says |

Learners get the run state without engine errors or job ids.

## Windows development

```powershell
cd C:\prem\Netopsys\skillbridge\Skillbridge
npm run dev                                   # backend :5000 + frontend (Vite)
cd Backend
npm test                                      # logic tests, no database
$env:RUN_DB_TESTS = '1'; npm test; Remove-Item Env:RUN_DB_TESTS   # + route/store tests (temporary course, deleted after)
node scripts/applyVideoTables.js --check      # video tables present in every tenant database?
cd ..\Frontend; npm run build; npx oxlint src

cd C:\prem\Netopsys\llm-model\engines\video-generation; python -m pytest -q
cd ..\video-renderer; python -m pytest -q tests   # the real FFmpeg test is skipped without ffmpeg
```

Note: the local `Backend/.env` points at the production database. The database tests only
touch a temporary course in the default database.

## Push to GitHub

```bash
# SkillBridge (remote "madhavi")
git add -A Backend Frontend && git status        # check: no .env, no backups/, no uploads/
git commit -m "..." && git push madhavi main

# llm-model (remote "origin")
git add engines/video-generation engines/video-renderer && git commit -m "..." && git push origin main
```

## Deploy

**Database (once per database, idempotent, additive only).** Take a backup first, then:

```bash
cd Backend && node scripts/applyVideoTables.js --check   # report only
node scripts/applyVideoTables.js                          # create missing tables/columns in default + every active tenant
```

**SkillBridge (Plesk / Passenger).** Pull the new commit in Plesk (Git), run *NPM install* for the
app (runs `prisma generate`), build the frontend (`npm run build:frontend`; the backend serves
`Frontend/dist`), then *Restart App*. Do not copy the local `.env` database lines to Plesk.
Add any new settings from `Backend/.env.production.example` to the Plesk environment.

**Engines (Ubuntu GPU server).**

```bash
cd /opt/ai-platform && git pull

# Renderer tests use unittest (no install); they include a real FFmpeg render.
cd engines/video-renderer && .venv/bin/python -m unittest discover -s tests -v && cd -

# The service venvs have no pytest: put it in a throwaway folder instead of the venv.
cd engines/video-generation
.venv/bin/python -m pip install -q --target /tmp/vg-pytest pytest
PYTHONPATH=/tmp/vg-pytest .venv/bin/python -m pytest -q -p no:cacheprovider tests
rm -rf /tmp/vg-pytest && cd -

sudo systemctl restart video-renderer video-generation video-worker
systemctl --no-pager status video-renderer video-generation video-worker | grep -E "●|Active"
sleep 5   # the services need a few seconds before they answer
curl -s http://127.0.0.1:8097/health; echo   # expect "nvenc_available": true
curl -s http://127.0.0.1:8098/health; echo   # expect "queue_available": true
nvidia-smi --query-gpu=name,memory.used,memory.total,encoder.stats.sessionCount --format=csv
```

The worker takes one job at a time; a restart interrupts the running lesson, and SkillBridge
retries it. Restart when no course is being generated if possible (Manage videos shows it).

**Before turning the avatar on:** `curl -s http://127.0.0.1:8096/health` must answer
`"status": "healthy"`. Then set `VIDEO_AVATAR_ENABLED=true` in SkillBridge and restart it.

## Smoke test after deploy

1. Admin → Courses → a course → **Manage videos**: settings chips and the lesson table load.
2. Pick one lesson with no video (or a short course) → **Make videos**; the run card shows
   "Lesson x of N" and the cell turns *Making...*, then *Live* (or *Needs review*).
3. Open the video in the preview: picture, voice, subtitles, parts list jumps to each part.
4. With `VIDEO_REQUIRE_APPROVAL=true`: a learner account does not see the video until **Approve and publish**.
5. **Hide from learners** → the learner player no longer shows it; **Publish again** brings it back.

## Rollback

| What | How |
|---|---|
| SkillBridge code | `git revert <commit>` (or redeploy the previous commit) and restart the app. The video tables can stay: older code ignores them. |
| Engines | `cd /opt/ai-platform && git checkout <previous commit> -- engines/video-generation engines/video-renderer && sudo systemctl restart video-renderer video-generation video-worker` |
| Avatar | `VIDEO_AVATAR_ENABLED=false` and restart SkillBridge. |
| Approval | `VIDEO_REQUIRE_APPROVAL=false`; videos already waiting still need an approve (or `UPDATE "VideoOutput" SET "approvalStatus"='APPROVED', "isPublished"=true WHERE "approvalStatus"='PENDING'`). |
| Database | Tables are additive. To undo fully, restore the backup taken before applying: `pg_restore --clean --if-exists -d <database> <backup>.dump`. This also undoes every change made since the backup. |

## Known limits

- The run lives in the SkillBridge process; durability comes from the database lease and resume,
  not from a queue. Several SkillBridge processes share work safely but do not split one course.
- Ollama and rendering share one GPU; the only memory guard is one engine job at a time.
- Lecture quality depends on the local model (gpt-oss:20b); one corrective retry is made, and
  the coverage report shows slides the lecture barely mentions.
- Existing lectures are not rewritten automatically; change `LECTURE_STYLE` to regenerate them all.
