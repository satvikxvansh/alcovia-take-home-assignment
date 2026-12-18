const fs = require('fs');
const path = require('path');
const { DATA_DIR, ACTIONS_LOG_PATH } = require('./config');
const { parseTimestamp, getIstYearMonth } = require('./utils/dates');

function readJson(filename) {
  const filePath = path.join(DATA_DIR, filename);
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

let state = null;

function buildBaseState() {
  const meta = readJson('meta.json');
  const nowMs = parseTimestamp(meta.now);
  if (nowMs === null) {
    throw new Error('Invalid meta.json "now" timestamp');
  }

  return {
    meta,
    nowMs,
    students: readJson('students.json'),
    parents: readJson('parents.json'),
    coaches: readJson('coaches.json'),
    roadmaps: readJson('roadmaps.json'),
    sessions: readJson('sessions.json'),
    progressLogs: readJson('progress_logs.json'),
    faqs: readJson('faqs.json'),
    rescheduleCounts: new Map(), // key: `${STUDENT_ID}:${YYYY-MM}` -> count
    taskCounter: 0,
    feedbackCounter: 0,
  };
}

function parseSuffixNumber(id, prefix) {
  if (typeof id !== 'string') return null;
  const match = new RegExp(`^${prefix}(\\d+)$`, 'i').exec(id.trim());
  return match ? Number(match[1]) : null;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function replayActionLog(targetState) {
  if (!fs.existsSync(ACTIONS_LOG_PATH)) return;

  const raw = fs.readFileSync(ACTIONS_LOG_PATH, 'utf8');
  if (!raw.trim()) return;

  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      // Ignore malformed JSONL lines without discarding valid historical entries
      continue;
    }

    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !isNonEmptyString(entry.tool)) {
      continue;
    }

    const tsMs = parseTimestamp(entry.timestamp);
    if (tsMs === null) {
      continue;
    }

    if (entry.tool === 'reschedule_session') {
      if (
        !isNonEmptyString(entry.session_id) ||
        !isNonEmptyString(entry.student_id) ||
        !isNonEmptyString(entry.old_start) ||
        !isNonEmptyString(entry.new_start)
      ) {
        continue;
      }

      const oldStartMs = parseTimestamp(entry.old_start);
      const newStartMs = parseTimestamp(entry.new_start);
      if (oldStartMs === null || newStartMs === null) {
        continue;
      }

      const sid = entry.session_id.trim().toUpperCase();
      const session = targetState.sessions.find(
        (s) => String(s.session_id).trim().toUpperCase() === sid
      );
      if (!session) {
        continue;
      }

      const sessionStudentId = String(session.student_id).trim().toUpperCase();
      const entryStudentId = entry.student_id.trim().toUpperCase();
      if (entryStudentId !== sessionStudentId) {
        continue;
      }

      const currentStartMs = parseTimestamp(session.start);
      if (currentStartMs === null || oldStartMs !== currentStartMs) {
        continue;
      }

      session.start = entry.new_start.trim();
      const monthKey = getIstYearMonth(tsMs);
      const countKey = `${sessionStudentId}:${monthKey}`;
      targetState.rescheduleCounts.set(
        countKey,
        (targetState.rescheduleCounts.get(countKey) || 0) + 1
      );
    } else if (entry.tool === 'escalate_to_coach') {
      if (
        !isNonEmptyString(entry.task_id) ||
        !isNonEmptyString(entry.student_id) ||
        !isNonEmptyString(entry.coach_id) ||
        !isNonEmptyString(entry.reason) ||
        !isNonEmptyString(entry.summary)
      ) {
        continue;
      }
      const num = parseSuffixNumber(entry.task_id, 'T-');
      if (num === null || num < 1) {
        continue;
      }
      const entryStudentId = entry.student_id.trim().toUpperCase();
      const entryCoachId = entry.coach_id.trim().toUpperCase();
      const student = targetState.students.find(
        (s) => String(s.student_id).trim().toUpperCase() === entryStudentId
      );
      if (!student) {
        continue;
      }
      const coach = targetState.coaches.find(
        (c) => String(c.coach_id).trim().toUpperCase() === entryCoachId
      );
      if (!coach || String(student.coach_id).trim().toUpperCase() !== entryCoachId) {
        continue;
      }
      targetState.taskCounter = Math.max(targetState.taskCounter, num);
    } else if (entry.tool === 'log_feedback') {
      if (
        !isNonEmptyString(entry.feedback_id) ||
        !isNonEmptyString(entry.student_id) ||
        !isNonEmptyString(entry.text)
      ) {
        continue;
      }
      const num = parseSuffixNumber(entry.feedback_id, 'FB-');
      if (num === null || num < 1) {
        continue;
      }
      const entryStudentId = entry.student_id.trim().toUpperCase();
      const student = targetState.students.find(
        (s) => String(s.student_id).trim().toUpperCase() === entryStudentId
      );
      if (!student) {
        continue;
      }
      targetState.feedbackCounter = Math.max(targetState.feedbackCounter, num);
    }
  }
}

function clearActionLog() {
  fs.writeFileSync(ACTIONS_LOG_PATH, '', 'utf8');
}

/**
 * Normal startup / reload: load original JSON data and replay actions_log.jsonl.
 * Does NOT clear existing action logs.
 */
function initStore() {
  const next = buildBaseState();
  replayActionLog(next);
  state = next;
  return state;
}

/**
 * Explicit reset: restore original JSON data and clear actions_log.jsonl.
 */
function resetStore() {
  clearActionLog();
  state = buildBaseState();
  return state;
}

function getState() {
  if (!state) {
    initStore();
  }
  return state;
}

function appendActionLog(entry) {
  const line = JSON.stringify(entry) + '\n';
  let prefix = '';
  if (fs.existsSync(ACTIONS_LOG_PATH)) {
    const stat = fs.statSync(ACTIONS_LOG_PATH);
    if (stat.size > 0) {
      const fd = fs.openSync(ACTIONS_LOG_PATH, 'r');
      try {
        const buf = Buffer.alloc(1);
        fs.readSync(fd, buf, 0, 1, stat.size - 1);
        if (buf[0] !== 0x0a) {
          prefix = '\n';
        }
      } finally {
        fs.closeSync(fd);
      }
    }
  }
  fs.appendFileSync(ACTIONS_LOG_PATH, prefix + line, 'utf8');
}

function getRescheduleCount(studentId, yearMonth) {
  const key = `${studentId.toUpperCase()}:${yearMonth}`;
  return getState().rescheduleCounts.get(key) || 0;
}

function incrementRescheduleCount(studentId, yearMonth) {
  const s = getState();
  const key = `${studentId.toUpperCase()}:${yearMonth}`;
  s.rescheduleCounts.set(key, (s.rescheduleCounts.get(key) || 0) + 1);
}

function peekNextTaskId() {
  const nextCounter = getState().taskCounter + 1;
  return {
    taskId: `T-${String(nextCounter).padStart(4, '0')}`,
    nextCounter,
  };
}

function commitTaskCounter(nextCounter) {
  getState().taskCounter = nextCounter;
}

function peekNextFeedbackId() {
  const nextCounter = getState().feedbackCounter + 1;
  return {
    feedbackId: `FB-${String(nextCounter).padStart(4, '0')}`,
    nextCounter,
  };
}

function commitFeedbackCounter(nextCounter) {
  getState().feedbackCounter = nextCounter;
}

module.exports = {
  initStore,
  resetStore,
  getState,
  appendActionLog,
  getRescheduleCount,
  incrementRescheduleCount,
  peekNextTaskId,
  commitTaskCounter,
  peekNextFeedbackId,
  commitFeedbackCounter,
};
