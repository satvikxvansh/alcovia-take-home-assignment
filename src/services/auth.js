const { AppError } = require('../utils/errors');

const VALID_ROLES = new Set(['teen', 'parent', 'coach']);

function normId(id) {
  return String(id).trim().toUpperCase();
}

/**
 * Validate caller_id and role against the dataset.
 * Throws invalid_request on malformed input, forbidden if caller does not exist for that role.
 */
function authenticateCaller(state, callerId, role) {
  if (typeof callerId !== 'string' || !callerId.trim()) {
    throw new AppError('invalid_request', 'caller_id must be a non-empty string');
  }
  if (typeof role !== 'string' || !VALID_ROLES.has(role)) {
    throw new AppError('invalid_request', 'role must be one of: teen, parent, coach');
  }

  const id = normId(callerId);
  let record = null;

  if (role === 'teen') {
    record = state.students.find((s) => normId(s.student_id) === id);
  } else if (role === 'parent') {
    record = state.parents.find((p) => normId(p.parent_id) === id);
  } else if (role === 'coach') {
    record = state.coaches.find((c) => normId(c.coach_id) === id);
  }

  if (!record) {
    throw new AppError('forbidden', 'Caller identity could not be verified for the given role');
  }

  return { role, callerId: id, record };
}

/**
 * Return the Set of normalized student_ids the authenticated caller is permitted to access.
 */
function getAuthorizedStudentIds(state, caller) {
  if (caller.role === 'teen') {
    return new Set([normId(caller.record.student_id)]);
  }
  if (caller.role === 'parent') {
    const linkedInParent = new Set((caller.record.student_ids || []).map(normId));
    const authorized = new Set();
    for (const s of state.students) {
      const sid = normId(s.student_id);
      const parentList = (s.parent_ids || []).map(normId);
      if (linkedInParent.has(sid) && parentList.includes(caller.callerId)) {
        authorized.add(sid);
      }
    }
    return authorized;
  }
  if (caller.role === 'coach') {
    const assignedInCoach = new Set((caller.record.student_ids || []).map(normId));
    const authorized = new Set();
    for (const s of state.students) {
      const sid = normId(s.student_id);
      if (assignedInCoach.has(sid) && normId(s.coach_id) === caller.callerId) {
        authorized.add(sid);
      }
    }
    return authorized;
  }
  return new Set();
}

/**
 * Authorize access to a specific student_id.
 * Checks authorization BEFORE checking record existence (prevents ID enumeration).
 */
function authorizeStudentAccess(state, caller, studentId) {
  if (typeof studentId !== 'string' || !studentId.trim()) {
    throw new AppError('invalid_request', 'student_id must be a non-empty string');
  }

  const targetId = normId(studentId);
  const allowedIds = getAuthorizedStudentIds(state, caller);

  if (!allowedIds.has(targetId)) {
    throw new AppError('forbidden', 'You are not authorized to access this student');
  }

  const student = state.students.find((s) => normId(s.student_id) === targetId);
  if (!student) {
    throw new AppError('not_found', `Student ${targetId} not found`);
  }

  return student;
}

module.exports = {
  normId,
  authenticateCaller,
  getAuthorizedStudentIds,
  authorizeStudentAccess,
};
