const { AppError } = require('../utils/errors');
const {
  parseTimestamp,
  parseProgressDate,
  overlapsWinterBreak,
  getIstYearMonth,
} = require('../utils/dates');
const {
  normId,
  authenticateCaller,
  getAuthorizedStudentIds,
  authorizeStudentAccess,
} = require('./auth');
const store = require('../store');

const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;
const MS_PER_MIN = 60 * 1000;
const MAX_RESCHEDULES_PER_MONTH = 3;

const STOPWORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'do', 'does', 'did',
  'how', 'what', 'when', 'where', 'who', 'why', 'which', 'can', 'could',
  'would', 'should', 'i', 'my', 'me', 'we', 'you', 'your', 'to', 'of',
  'in', 'on', 'for', 'with', 'at', 'by', 'from', 'it', 'this', 'that',
  'there', 'be', 'have', 'has', 'or', 'and', 'if',
]);

const TOOL_DEFINITIONS = [
  {
    name: 'list_students',
    description:
      'List all students the authenticated caller is authorized to access, optionally filtered by a case-insensitive partial name match. Teens see only themselves, parents see their linked children, and coaches see their assigned students.',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Optional partial or full student name to filter by (case-insensitive).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_roadmap',
    description:
      'Retrieve the personal goals and milestones roadmap for a specific authorized student. Returns not_found if the student does not have a roadmap yet.',
    parameters: {
      type: 'object',
      properties: {
        student_id: {
          type: 'string',
          description: 'The ID of the student (e.g., ST001).',
        },
      },
      required: ['student_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_sessions',
    description:
      'List mentor sessions for an authorized student, sorted chronologically (earliest first). Filter by status: "upcoming" (scheduled and in the future), "past" (at or before current time, excluding cancelled), or omit to see all sessions including cancelled ones. Internal coach notes are never returned.',
    parameters: {
      type: 'object',
      properties: {
        student_id: {
          type: 'string',
          description: 'The ID of the student (e.g., ST001).',
        },
        status: {
          type: 'string',
          enum: ['upcoming', 'past'],
          description: 'Optional filter: "upcoming", "past", or omit for all sessions.',
        },
      },
      required: ['student_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_progress',
    description:
      'Retrieve dated progress log entries for an authorized student, sorted chronologically (earliest first). Supports optional inclusive "from" and "to" date filters in YYYY-MM-DD or DD/MM/YYYY format.',
    parameters: {
      type: 'object',
      properties: {
        student_id: {
          type: 'string',
          description: 'The ID of the student (e.g., ST012).',
        },
        from: {
          type: 'string',
          description: 'Optional inclusive start date (YYYY-MM-DD or DD/MM/YYYY).',
        },
        to: {
          type: 'string',
          description: 'Optional inclusive end date (YYYY-MM-DD or DD/MM/YYYY).',
        },
      },
      required: ['student_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_faqs',
    description:
      'Search Alcovia program FAQs using a natural-language query. Returns relevant entries ranked best-first (or an empty array if nothing matches). Automatically uses the most recently updated version of conflicting FAQs and restricts internal-only FAQs to coaches.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query describing the question or topic.',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'reschedule_session',
    description:
      'Move a scheduled future session to a new timezone-aware ISO-8601 datetime. Enforces authorization, 12-hour minimum notice before the original session, future target time, winter break blackout (Dec 30 - Jan 3 IST), no overlap with other scheduled sessions for the same student, and a maximum of 3 reschedules per student per calendar month.',
    parameters: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'The ID of the session to reschedule (e.g., S005).',
        },
        new_datetime: {
          type: 'string',
          description: 'New timezone-aware ISO-8601 datetime (e.g., 2026-12-28T17:30:00+05:30).',
        },
      },
      required: ['session_id', 'new_datetime'],
      additionalProperties: false,
    },
  },
  {
    name: 'escalate_to_coach',
    description:
      'Create an escalation task for a student\'s assigned coach (e.g., mentor change request or urgent concern). The coach_id is always derived from the student\'s actual assignment.',
    parameters: {
      type: 'object',
      properties: {
        student_id: {
          type: 'string',
          description: 'The ID of the student (e.g., ST009).',
        },
        reason: {
          type: 'string',
          description: 'Short category or reason for escalation (e.g., mentor_change).',
        },
        summary: {
          type: 'string',
          description: 'Detailed summary of the request or issue for the coach.',
        },
      },
      required: ['student_id', 'reason', 'summary'],
      additionalProperties: false,
    },
  },
  {
    name: 'log_feedback',
    description:
      'Record feedback or a complaint for an authorized student. Persists the entry to the action log without triggering external messages.',
    parameters: {
      type: 'object',
      properties: {
        student_id: {
          type: 'string',
          description: 'The ID of the student (e.g., ST010).',
        },
        text: {
          type: 'string',
          description: 'Non-empty feedback or complaint text.',
        },
      },
      required: ['student_id', 'text'],
      additionalProperties: false,
    },
  },
];

function validateAllowedKeys(obj, allowedKeys, contextLabel = 'argument') {
  const allowed = new Set(allowedKeys);
  const unexpected = Object.keys(obj).filter((k) => !allowed.has(k));
  if (unexpected.length > 0) {
    throw new AppError(
      'invalid_request',
      `Unexpected ${contextLabel}(s): ${unexpected.join(', ')}`
    );
  }
}

function formatSession(s) {
  return {
    session_id: s.session_id,
    student_id: s.student_id,
    type: s.type,
    mentor_name: s.mentor_name,
    start: s.start,
    duration_min: s.duration_min,
    status: s.status,
    summary: s.summary_for_family ? s.summary_for_family : null,
  };
}

function tokenize(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

const handlers = {
  list_students(state, caller, args) {
    validateAllowedKeys(args, ['name']);
    if (args.name !== undefined && typeof args.name !== 'string') {
      throw new AppError('invalid_request', 'name must be a string');
    }

    const allowedIds = getAuthorizedStudentIds(state, caller);
    const nameFilter =
      typeof args.name === 'string' && args.name.trim()
        ? args.name.trim().toLowerCase()
        : null;

    const students = state.students
      .filter((s) => allowedIds.has(normId(s.student_id)))
      .filter((s) => !nameFilter || s.name.trim().toLowerCase().includes(nameFilter))
      .map((s) => ({
        student_id: s.student_id,
        name: s.name,
        grade: s.grade,
        coach_id: s.coach_id,
        status: s.status,
      }));

    return { students };
  },

  get_roadmap(state, caller, args) {
    validateAllowedKeys(args, ['student_id']);
    const student = authorizeStudentAccess(state, caller, args.student_id);
    const roadmap = state.roadmaps.find(
      (r) => normId(r.student_id) === normId(student.student_id)
    );
    if (!roadmap) {
      throw new AppError('not_found', `No roadmap found for student ${student.student_id}`);
    }
    return {
      student_id: roadmap.student_id,
      updated_at: roadmap.updated_at,
      goals: roadmap.goals,
    };
  },

  list_sessions(state, caller, args) {
    validateAllowedKeys(args, ['student_id', 'status']);
    const student = authorizeStudentAccess(state, caller, args.student_id);

    if (
      args.status !== undefined &&
      args.status !== 'upcoming' &&
      args.status !== 'past'
    ) {
      throw new AppError('invalid_request', 'status must be "upcoming", "past", or omitted');
    }

    const targetId = normId(student.student_id);
    const sessions = state.sessions
      .filter((s) => normId(s.student_id) === targetId)
      .filter((s) => {
        const startMs = parseTimestamp(s.start);
        if (args.status === 'upcoming') {
          return startMs !== null && s.status === 'scheduled' && startMs > state.nowMs;
        }
        if (args.status === 'past') {
          return startMs !== null && startMs <= state.nowMs && s.status !== 'cancelled';
        }
        return true;
      })
      .sort((a, b) => {
        const aMs = parseTimestamp(a.start);
        const bMs = parseTimestamp(b.start);
        if (aMs === null && bMs === null) {
          return String(a.session_id).localeCompare(String(b.session_id));
        }
        if (aMs === null) return 1;
        if (bMs === null) return -1;
        if (aMs !== bMs) return aMs - bMs;
        return String(a.session_id).localeCompare(String(b.session_id));
      })
      .map(formatSession);

    return { sessions };
  },

  get_progress(state, caller, args) {
    validateAllowedKeys(args, ['student_id', 'from', 'to']);
    const student = authorizeStudentAccess(state, caller, args.student_id);

    let fromMs = null;
    let toMs = null;

    if (args.from !== undefined) {
      fromMs = parseProgressDate(args.from);
      if (fromMs === null) {
        throw new AppError('invalid_request', 'Invalid "from" date format');
      }
    }
    if (args.to !== undefined) {
      toMs = parseProgressDate(args.to);
      if (toMs === null) {
        throw new AppError('invalid_request', 'Invalid "to" date format');
      }
    }
    if (fromMs !== null && toMs !== null && fromMs > toMs) {
      throw new AppError('invalid_request', '"from" date must not be after "to" date');
    }

    const targetId = normId(student.student_id);
    const entries = state.progressLogs
      .map((entry) => ({ entry, dateMs: parseProgressDate(entry.date) }))
      .filter(({ entry, dateMs }) => {
        if (normId(entry.student_id) !== targetId) return false;
        if (dateMs === null) return false;
        if (fromMs !== null && dateMs < fromMs) return false;
        if (toMs !== null && dateMs > toMs) return false;
        return true;
      })
      .sort((a, b) => {
        if (a.dateMs !== b.dateMs) return a.dateMs - b.dateMs;
        return String(a.entry.log_id).localeCompare(String(b.entry.log_id));
      })
      .map(({ entry }) => ({
        log_id: entry.log_id,
        student_id: entry.student_id,
        date: entry.date,
        text: entry.text,
      }));

    return { entries };
  },

  search_faqs(state, caller, args) {
    validateAllowedKeys(args, ['query']);
    if (typeof args.query !== 'string' || !args.query.trim()) {
      throw new AppError('invalid_request', 'query must be a non-empty string');
    }

    const rawQuery = args.query.trim().toLowerCase();
    const rawTokens = tokenize(rawQuery);
    const meaningfulTokens = rawTokens.filter((t) => !STOPWORDS.has(t));
    const queryTokens = [...new Set(meaningfulTokens.length ? meaningfulTokens : rawTokens)];

    if (queryTokens.length === 0) {
      return { results: [] };
    }

    const latestByQuestion = new Map();
    for (const faq of state.faqs) {
      if (faq.audience === 'internal' && caller.role !== 'coach') {
        continue;
      }
      const qKey = faq.question.trim().toLowerCase();
      const existing = latestByQuestion.get(qKey);
      if (!existing || faq.updated_at > existing.updated_at) {
        latestByQuestion.set(qKey, faq);
      }
    }

    const scored = [];
    for (const faq of latestByQuestion.values()) {
      const qLower = faq.question.toLowerCase();
      const aLower = faq.answer.toLowerCase();
      const qTokens = new Set(tokenize(qLower));
      const aTokens = new Set(tokenize(aLower));

      let score = 0;
      if (qLower.includes(rawQuery)) score += 10;
      if (aLower.includes(rawQuery)) score += 5;

      for (const token of queryTokens) {
        if (qTokens.has(token)) score += 3;
        else if (aTokens.has(token)) score += 1;
      }

      if (score > 0) {
        scored.push({ faq, score });
      }
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.faq.updated_at !== a.faq.updated_at) {
        return b.faq.updated_at.localeCompare(a.faq.updated_at);
      }
      return a.faq.faq_id.localeCompare(b.faq.faq_id);
    });

    return {
      results: scored.map(({ faq }) => ({
        faq_id: faq.faq_id,
        question: faq.question,
        answer: faq.answer,
        updated_at: faq.updated_at,
      })),
    };
  },

  reschedule_session(state, caller, args) {
    validateAllowedKeys(args, ['session_id', 'new_datetime']);
    if (typeof args.session_id !== 'string' || !args.session_id.trim()) {
      throw new AppError('invalid_request', 'session_id must be a non-empty string');
    }
    if (typeof args.new_datetime !== 'string' || !args.new_datetime.trim()) {
      throw new AppError('invalid_request', 'new_datetime must be a non-empty string');
    }

    // 1 & 2. Authorize before revealing whether session_id exists (prevents enumeration)
    const targetSessionId = normId(args.session_id);
    const session = state.sessions.find((s) => normId(s.session_id) === targetSessionId);
    const allowedIds = getAuthorizedStudentIds(state, caller);

    if (!session || !allowedIds.has(normId(session.student_id))) {
      throw new AppError('forbidden', 'You are not authorized to access this session');
    }

    const student = state.students.find(
      (s) => normId(s.student_id) === normId(session.student_id)
    );
    if (!student) {
      throw new AppError('not_found', 'Student record not found');
    }

    // 3. Session status is scheduled
    if (session.status !== 'scheduled') {
      throw new AppError(
        'invalid_request',
        `Cannot reschedule session ${session.session_id} with status "${session.status}"`
      );
    }

    // Validate duration before overlap / boundary calculations
    if (
      typeof session.duration_min !== 'number' ||
      !Number.isFinite(session.duration_min) ||
      session.duration_min <= 0
    ) {
      throw new AppError('invalid_request', 'Session has an invalid duration');
    }

    // 4. Original session is in the future according to meta.now
    const origStartMs = parseTimestamp(session.start);
    if (origStartMs === null || origStartMs <= state.nowMs) {
      throw new AppError(
        'invalid_request',
        'Cannot reschedule a session that has already started or passed'
      );
    }

    // 5. At least 12 hours remain before the original session
    if (origStartMs - state.nowMs < TWELVE_HOURS_MS) {
      throw new AppError(
        'invalid_request',
        'Sessions must be rescheduled at least 12 hours before the scheduled start time'
      );
    }

    // 6. new_datetime is a valid timezone-aware datetime and is in the future
    const newStartMs = parseTimestamp(args.new_datetime);
    if (newStartMs === null) {
      throw new AppError(
        'invalid_request',
        'new_datetime must be a valid ISO-8601 datetime with an explicit timezone offset'
      );
    }
    if (newStartMs <= state.nowMs) {
      throw new AppError('invalid_request', 'new_datetime must be in the future');
    }
    if (newStartMs === origStartMs) {
      throw new AppError('invalid_request', 'Session is already scheduled at that time');
    }

    // 7. Reject intervals overlapping winter break: Dec 30 through Jan 3, inclusive
    const durationMs = session.duration_min * MS_PER_MIN;
    const newEndMs = newStartMs + durationMs;
    if (overlapsWinterBreak(newStartMs, newEndMs)) {
      throw new AppError(
        'invalid_request',
        'Sessions cannot be scheduled during winter break (December 30 to January 3)'
      );
    }

    // 8. Reject a new time that overlaps another scheduled session for the same student
    const studentNorm = normId(student.student_id);
    for (const other of state.sessions) {
      if (
        normId(other.student_id) !== studentNorm ||
        normId(other.session_id) === targetSessionId ||
        other.status !== 'scheduled'
      ) {
        continue;
      }
      const otherStart = parseTimestamp(other.start);
      if (otherStart === null) continue;
      if (
        typeof other.duration_min !== 'number' ||
        !Number.isFinite(other.duration_min) ||
        other.duration_min <= 0
      ) {
        continue;
      }
      const otherEnd = otherStart + other.duration_min * MS_PER_MIN;
      if (newStartMs < otherEnd && otherStart < newEndMs) {
        throw new AppError(
          'invalid_request',
          `New time overlaps with existing scheduled session ${other.session_id}`
        );
      }
    }

    // 9. Enforce limit of 3 successful reschedules per student per calendar month
    const monthKey = getIstYearMonth(state.nowMs);
    if (store.getRescheduleCount(student.student_id, monthKey) >= MAX_RESCHEDULES_PER_MONTH) {
      throw new AppError(
        'invalid_request',
        `Student ${student.student_id} has reached the limit of ${MAX_RESCHEDULES_PER_MONTH} reschedules for this month`
      );
    }

    // Log first so failed writes leave state untouched
    const oldStart = session.start;
    const newStartStr = args.new_datetime.trim();
    store.appendActionLog({
      timestamp: state.meta.now,
      tool: 'reschedule_session',
      caller_id: caller.callerId,
      role: caller.role,
      student_id: student.student_id,
      session_id: session.session_id,
      old_start: oldStart,
      new_start: newStartStr,
    });

    session.start = newStartStr;
    store.incrementRescheduleCount(student.student_id, monthKey);

    return { session: formatSession(session) };
  },

  escalate_to_coach(state, caller, args) {
    // Allow coach_id in args to be safely ignored, while rejecting other unexpected keys
    validateAllowedKeys(args, ['student_id', 'reason', 'summary', 'coach_id']);
    const student = authorizeStudentAccess(state, caller, args.student_id);

    if (typeof args.reason !== 'string' || !args.reason.trim()) {
      throw new AppError('invalid_request', 'reason must be a non-empty string');
    }
    if (typeof args.summary !== 'string' || !args.summary.trim()) {
      throw new AppError('invalid_request', 'summary must be a non-empty string');
    }

    const reason = args.reason.trim();
    const summary = args.summary.trim();
    const coachId = student.coach_id;
    const { taskId, nextCounter } = store.peekNextTaskId();

    store.appendActionLog({
      timestamp: state.meta.now,
      tool: 'escalate_to_coach',
      caller_id: caller.callerId,
      role: caller.role,
      task_id: taskId,
      student_id: student.student_id,
      coach_id: coachId,
      reason,
      summary,
    });

    store.commitTaskCounter(nextCounter);

    return {
      task: {
        task_id: taskId,
        student_id: student.student_id,
        coach_id: coachId,
        reason,
      },
    };
  },

  log_feedback(state, caller, args) {
    validateAllowedKeys(args, ['student_id', 'text']);
    const student = authorizeStudentAccess(state, caller, args.student_id);

    if (typeof args.text !== 'string' || !args.text.trim()) {
      throw new AppError('invalid_request', 'text must be a non-empty string');
    }

    const text = args.text.trim();
    const { feedbackId, nextCounter } = store.peekNextFeedbackId();

    store.appendActionLog({
      timestamp: state.meta.now,
      tool: 'log_feedback',
      caller_id: caller.callerId,
      role: caller.role,
      feedback_id: feedbackId,
      student_id: student.student_id,
      text,
    });

    store.commitFeedbackCounter(nextCounter);

    return {
      feedback: {
        feedback_id: feedbackId,
        student_id: student.student_id,
      },
    };
  },
};

function executeTool(state, toolName, body) {
  const handler = handlers[toolName];
  if (!handler) {
    throw new AppError('not_found', `Unknown tool: ${toolName}`);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new AppError('invalid_request', 'Request body must be a JSON object');
  }
  validateAllowedKeys(body, ['caller_id', 'role', 'args'], 'request field');

  const caller = authenticateCaller(state, body.caller_id, body.role);
  const args = body.args === undefined ? {} : body.args;
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new AppError('invalid_request', 'args must be a JSON object');
  }

  return handler(state, caller, args);
}

module.exports = {
  TOOL_DEFINITIONS,
  executeTool,
};
