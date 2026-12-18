# Alcovia Tool Layer Service

HTTP tool-layer service built with Node.js and Express for the Alcovia AI assistant.

## Setup & Running

```bash
npm install
npm start
```

- **Start command:** `npm start` (listens on `process.env.PORT` or `3000`).
- **Run tests:** `npm test`
- **Data location:** Uses the `data/` directory next to `package.json` (or `process.env.DATA_DIR` if set). Source JSON files are treated as read-only.

## Endpoints

- `GET /tools` — Returns all 8 tool definitions (`name`, `description`, and JSON `parameters` schema).
- `POST /tools/:tool_name` — Executes a tool with `{ caller_id, role, args }` and returns `{ ok: true, data }` or `{ ok: false, error: { code, message } }`.
- `POST /reset` — Restores the original dataset from `data/` and clears `actions_log.jsonl`.

## Persistence & Replay

- Successful `reschedule_session`, `escalate_to_coach`, and `log_feedback` calls append JSON lines to `actions_log.jsonl` before committing in-memory state, so failed log writes leave state and ID counters untouched.
- Normal startup (`createApp()` / `initStore()`) loads the base JSON files and replays `actions_log.jsonl` in order to restore rescheduled session times, monthly reschedule counts, and `T-XXXX` / `FB-XXXX` counters. Malformed or incomplete log lines are skipped without discarding valid history.
- Only `POST /reset` clears `actions_log.jsonl`.

## Data Anomalies & Business Rules

1. **Casing & whitespace:** `ST011` (`" aarav khanna"`) and `L010` (`"st003"`) are matched case-insensitively with trimmed names.
2. **Mixed dates & timezones:** `progress_logs.json` parses both `YYYY-MM-DD` and `DD/MM/YYYY`; `sessions.json` converts `Z` and offset timestamps (e.g. `S007`) against `meta.json`'s `now` (`2026-12-21T10:00:00+05:30`).
3. **Privacy & anti-enumeration:** Unknown and unauthorized `student_id` or `session_id` requests both return `forbidden`; `internal_note` and `logged_by` are never exposed; `internal` FAQs (`F020`, `F021`) are coach-only.
4. **Conflicting FAQs & special statuses:** `F017` supersedes `F002`; `F018` supersedes `F003`. `ST013` (paused) remains accessible; `ST015` (no roadmap) returns `not_found`. `S006` (past `scheduled`) and `S009` (`cancelled`) preserve their recorded statuses.
5. **Rescheduling:** Requires `scheduled` status, future start time, >= 12h notice, timezone-aware future `new_datetime`, no winter break overlap (Dec 30 – Jan 3 IST), no overlap with other scheduled sessions, and <= 3 successful reschedules per student per month.
6. **Escalation:** Caller-supplied `coach_id` is ignored; `coach_id` is always derived from the student's record.
