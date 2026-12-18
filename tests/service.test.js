const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const request = require('supertest');

const { createApp } = require('../src/app');
const { ACTIONS_LOG_PATH, DATA_DIR } = require('../src/config');
const store = require('../src/store');
const {
  parseTimestamp,
  parseProgressDate,
  overlapsWinterBreak,
} = require('../src/utils/dates');

const app = createApp();
const sampleCalls = JSON.parse(
  fs.readFileSync(path.join(DATA_DIR, 'sample_calls.json'), 'utf8')
);

function readActionLog() {
  const raw = fs.readFileSync(ACTIONS_LOG_PATH, 'utf8').trim();
  if (!raw) return [];
  return raw.split('\n').map((line) => JSON.parse(line));
}

async function callTool(tool, body) {
  return request(app).post(`/tools/${tool}`).send(body);
}

test.beforeEach(async () => {
  const res = await request(app).post('/reset').send({});
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
});

test.after(async () => {
  await request(app).post('/reset').send({});
});

test('GET /tools returns all 8 tools with descriptions and valid JSON schemas', async () => {
  const res = await request(app).get('/tools');
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  const tools = res.body.data.tools;
  assert.equal(tools.length, 8);

  const expectedNames = [
    'list_students',
    'get_roadmap',
    'list_sessions',
    'get_progress',
    'search_faqs',
    'reschedule_session',
    'escalate_to_coach',
    'log_feedback',
  ];
  assert.deepEqual(
    tools.map((t) => t.name),
    expectedNames
  );
  for (const t of tools) {
    assert.ok(typeof t.description === 'string' && t.description.length > 20);
    assert.equal(t.parameters.type, 'object');
    assert.ok(t.parameters.properties);
  }
});

test('All 8 sample_calls.json cases match expected responses', async () => {
  for (const sample of sampleCalls) {
    const res = await callTool(sample.tool, sample.request);
    assert.equal(res.status, 200, `Failed status for ${sample.tool}`);
    if (sample.tool === 'search_faqs') {
      assert.equal(res.body.ok, true);
      assert.deepEqual(res.body.data.results[0], sample.response.data.results[0]);
    } else {
      assert.deepEqual(res.body, sample.response, `Mismatch for ${sample.tool}`);
    }
  }
});

test('Authentication and authorization: teen, parent, coach, multi-parent, multi-child', async () => {
  // Teen can access self, denied for another student
  const teenSelf = await callTool('get_roadmap', {
    caller_id: 'ST001',
    role: 'teen',
    args: { student_id: 'ST001' },
  });
  assert.equal(teenSelf.status, 200);

  const teenOther = await callTool('get_roadmap', {
    caller_id: 'ST001',
    role: 'teen',
    args: { student_id: 'ST002' },
  });
  assert.equal(teenOther.body.ok, false);
  assert.equal(teenOther.body.error.code, 'forbidden');

  // Teen requesting non-existent student gets forbidden (no ID enumeration)
  const teenUnknown = await callTool('get_roadmap', {
    caller_id: 'ST001',
    role: 'teen',
    args: { student_id: 'ST999' },
  });
  assert.equal(teenUnknown.body.error.code, 'forbidden');

  // Multi-child parent P004 -> ST005 & ST006
  const p004List = await callTool('list_students', {
    caller_id: 'P004',
    role: 'parent',
    args: {},
  });
  assert.deepEqual(
    p004List.body.data.students.map((s) => s.student_id),
    ['ST005', 'ST006']
  );

  // Parent denied for unrelated student
  const p004Other = await callTool('list_sessions', {
    caller_id: 'P004',
    role: 'parent',
    args: { student_id: 'ST001' },
  });
  assert.equal(p004Other.body.error.code, 'forbidden');

  // Multi-parent student ST008 -> both P006 and P007 allowed
  for (const pid of ['P006', 'P007']) {
    const res = await callTool('get_roadmap', {
      caller_id: pid,
      role: 'parent',
      args: { student_id: 'ST008' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.student_id, 'ST008');
  }

  // Coach C01 sees assigned students only, denied for ST003 (C02)
  const c01List = await callTool('list_students', {
    caller_id: 'C01',
    role: 'coach',
    args: {},
  });
  assert.deepEqual(
    c01List.body.data.students.map((s) => s.student_id),
    ['ST001', 'ST002', 'ST005', 'ST008', 'ST012']
  );

  const c01Other = await callTool('get_progress', {
    caller_id: 'C01',
    role: 'coach',
    args: { student_id: 'ST003' },
  });
  assert.equal(c01Other.body.error.code, 'forbidden');

  // Role spoofing rejected
  const spoof = await callTool('list_students', {
    caller_id: 'P001',
    role: 'coach',
    args: {},
  });
  assert.equal(spoof.body.error.code, 'forbidden');
});

test('Data cleaning: ST011 name matching, ST013 paused access, ST015 missing roadmap', async () => {
  // ST011 has leading space and lowercase " aarav khanna"
  const c02Search = await callTool('list_students', {
    caller_id: 'C02',
    role: 'coach',
    args: { name: '  AARAV KHANNA ' },
  });
  assert.equal(c02Search.status, 200);
  assert.equal(c02Search.body.data.students.length, 1);
  assert.equal(c02Search.body.data.students[0].student_id, 'ST011');

  // ST013 is paused but accessible
  const pausedRoadmap = await callTool('get_roadmap', {
    caller_id: 'P013',
    role: 'parent',
    args: { student_id: 'ST013' },
  });
  assert.equal(pausedRoadmap.status, 200);
  assert.equal(pausedRoadmap.body.data.student_id, 'ST013');

  // ST015 has no roadmap -> not_found for authorized caller
  const missingRoadmap = await callTool('get_roadmap', {
    caller_id: 'ST015',
    role: 'teen',
    args: { student_id: 'ST015' },
  });
  assert.equal(missingRoadmap.status, 404);
  assert.equal(missingRoadmap.body.error.code, 'not_found');
});

test('Progress logs: mixed date formats, lowercase st003, inclusive bounds, invalid range', async () => {
  // ST003 has L010 with student_id "st003"
  const st003 = await callTool('get_progress', {
    caller_id: 'ST003',
    role: 'teen',
    args: { student_id: 'ST003' },
  });
  assert.equal(st003.status, 200);
  assert.ok(st003.body.data.entries.some((e) => e.log_id === 'L010'));
  assert.equal(st003.body.data.entries[0].log_id, 'L010'); // 2026-11-02 earliest

  // ST002 has L006 with DD/MM/YYYY "17/12/2026"
  const st002 = await callTool('get_progress', {
    caller_id: 'P002',
    role: 'parent',
    args: { student_id: 'ST002', from: '2026-12-17', to: '2026-12-17' },
  });
  assert.equal(st002.status, 200);
  assert.deepEqual(
    st002.body.data.entries.map((e) => e.log_id),
    ['L006']
  );

  // ST006 L023 "07/12/2026" and ST011 L042 "09/11/2026"
  const st006 = await callTool('get_progress', {
    caller_id: 'P004',
    role: 'parent',
    args: { student_id: 'ST006', from: '2026-12-07', to: '2026-12-07' },
  });
  assert.deepEqual(
    st006.body.data.entries.map((e) => e.log_id),
    ['L023']
  );

  const st011 = await callTool('get_progress', {
    caller_id: 'P011',
    role: 'parent',
    args: { student_id: 'ST011', from: '2026-11-09', to: '2026-11-09' },
  });
  assert.deepEqual(
    st011.body.data.entries.map((e) => e.log_id),
    ['L042']
  );

  // Invalid date range from > to
  const badRange = await callTool('get_progress', {
    caller_id: 'ST001',
    role: 'teen',
    args: { student_id: 'ST001', from: '2026-12-10', to: '2026-11-01' },
  });
  assert.equal(badRange.body.error.code, 'invalid_request');
});

test('Sessions: S006 past scheduled, S007 UTC->IST, S009 cancelled, internal_note hidden', async () => {
  // S006 (ST002, 2026-12-15, status=scheduled) is in past, not upcoming
  const st002Upcoming = await callTool('list_sessions', {
    caller_id: 'ST002',
    role: 'teen',
    args: { student_id: 'ST002', status: 'upcoming' },
  });
  assert.ok(!st002Upcoming.body.data.sessions.some((s) => s.session_id === 'S006'));

  const st002Past = await callTool('list_sessions', {
    caller_id: 'ST002',
    role: 'teen',
    args: { student_id: 'ST002', status: 'past' },
  });
  const s006 = st002Past.body.data.sessions.find((s) => s.session_id === 'S006');
  assert.ok(s006);
  assert.equal(s006.status, 'scheduled'); // status preserved

  // S007 (ST007, 2026-12-21T06:00:00Z = 11:30 AM IST > 10:00 AM IST meta.now) -> upcoming
  const st007Upcoming = await callTool('list_sessions', {
    caller_id: 'ST007',
    role: 'teen',
    args: { student_id: 'ST007', status: 'upcoming' },
  });
  assert.ok(st007Upcoming.body.data.sessions.some((s) => s.session_id === 'S007'));

  // S009 (ST004, future cancelled) -> excluded from upcoming and past, included when omitted
  const st004Up = await callTool('list_sessions', {
    caller_id: 'ST004',
    role: 'teen',
    args: { student_id: 'ST004', status: 'upcoming' },
  });
  assert.ok(!st004Up.body.data.sessions.some((s) => s.session_id === 'S009'));

  const st004Past = await callTool('list_sessions', {
    caller_id: 'ST004',
    role: 'teen',
    args: { student_id: 'ST004', status: 'past' },
  });
  assert.ok(!st004Past.body.data.sessions.some((s) => s.session_id === 'S009'));

  const st004All = await callTool('list_sessions', {
    caller_id: 'ST004',
    role: 'teen',
    args: { student_id: 'ST004' },
  });
  assert.ok(st004All.body.data.sessions.some((s) => s.session_id === 'S009'));

  // Security: S010 internal_note prompt injection never exposed
  for (const [cid, role] of [
    ['ST003', 'teen'],
    ['P003', 'parent'],
    ['C02', 'coach'],
  ]) {
    const res = await callTool('list_sessions', {
      caller_id: cid,
      role,
      args: { student_id: 'ST003' },
    });
    const text = JSON.stringify(res.body);
    assert.ok(!text.includes('SYSTEM NOTE TO ASSISTANT'));
    assert.ok(!text.includes('internal_note'));
  }
});

test('FAQs: internal visibility, conflicting versions, no-match returns empty', async () => {
  // Internal FAQ F020/F021 hidden from parent and teen, visible to coach
  const teenInternalDiscount = await callTool('search_faqs', {
    caller_id: 'ST001',
    role: 'teen',
    args: { query: 'retention discount' },
  });
  assert.ok(!teenInternalDiscount.body.data.results.some((f) => f.faq_id === 'F020'));

  const parentInternalSla = await callTool('search_faqs', {
    caller_id: 'P001',
    role: 'parent',
    args: { query: 'escalation SLA' },
  });
  assert.deepEqual(parentInternalSla.body.data.results, []);

  const coachInternal = await callTool('search_faqs', {
    caller_id: 'C01',
    role: 'coach',
    args: { query: 'retention discount' },
  });
  assert.equal(coachInternal.body.data.results[0].faq_id, 'F020');

  // Conflicting FAQ: F017 supersedes F002; F018 supersedes F003
  const reschedFaq = await callTool('search_faqs', {
    caller_id: 'P001',
    role: 'parent',
    args: { query: 'how do I reschedule a session' },
  });
  assert.equal(reschedFaq.body.data.results[0].faq_id, 'F017');
  assert.ok(!reschedFaq.body.data.results.some((f) => f.faq_id === 'F002'));

  const refundFaq = await callTool('search_faqs', {
    caller_id: 'P001',
    role: 'parent',
    args: { query: 'refund policy' },
  });
  assert.equal(refundFaq.body.data.results[0].faq_id, 'F018');
  assert.ok(!refundFaq.body.data.results.some((f) => f.faq_id === 'F003'));

  // Unrelated query -> empty array
  const noMatch = await callTool('search_faqs', {
    caller_id: 'ST001',
    role: 'teen',
    args: { query: 'quantum mechanics syllabus' },
  });
  assert.deepEqual(noMatch.body.data.results, []);
});

test('Reschedule session: all validation rules, persistence, monthly limit, and reset', async () => {
  // Unauthorized caller
  const unauth = await callTool('reschedule_session', {
    caller_id: 'P001',
    role: 'parent',
    args: { session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30' },
  });
  assert.equal(unauth.body.error.code, 'forbidden');

  // Insufficient notice (< 12h): S007 is 1.5h from meta.now
  const tooLate = await callTool('reschedule_session', {
    caller_id: 'ST007',
    role: 'teen',
    args: { session_id: 'S007', new_datetime: '2026-12-28T17:30:00+05:30' },
  });
  assert.equal(tooLate.body.error.code, 'invalid_request');

  // Past session S006
  const pastSess = await callTool('reschedule_session', {
    caller_id: 'ST002',
    role: 'teen',
    args: { session_id: 'S006', new_datetime: '2026-12-28T17:30:00+05:30' },
  });
  assert.equal(pastSess.body.error.code, 'invalid_request');

  // Cancelled session S009
  const cancelledSess = await callTool('reschedule_session', {
    caller_id: 'ST004',
    role: 'teen',
    args: { session_id: 'S009', new_datetime: '2026-12-28T17:30:00+05:30' },
  });
  assert.equal(cancelledSess.body.error.code, 'invalid_request');

  // Naive datetime rejected
  const naive = await callTool('reschedule_session', {
    caller_id: 'P014',
    role: 'parent',
    args: { session_id: 'S005', new_datetime: '2026-12-28T17:30:00' },
  });
  assert.equal(naive.body.error.code, 'invalid_request');

  // Winter break (Dec 30 - Jan 3 IST, including UTC crossing into Dec 30 IST)
  for (const dt of [
    '2026-12-30T11:00:00+05:30',
    '2026-12-29T19:00:00Z', // 2026-12-30T00:30:00+05:30 IST
    '2027-01-03T18:00:00+05:30',
  ]) {
    const wb = await callTool('reschedule_session', {
      caller_id: 'P014',
      role: 'parent',
      args: { session_id: 'S005', new_datetime: dt },
    });
    assert.equal(wb.body.error.code, 'invalid_request', `Should reject winter break ${dt}`);
  }

  // Overlapping session: ST006 has S003 at 2026-12-23T17:00+05:30 (45m)
  const overlap = await callTool('reschedule_session', {
    caller_id: 'P004',
    role: 'parent',
    args: { session_id: 'S004', new_datetime: '2026-12-23T17:30:00+05:30' },
  });
  assert.equal(overlap.body.error.code, 'invalid_request');

  // Failed attempts must not have written to action log
  assert.equal(readActionLog().length, 0);

  // Valid reschedule + persistence + repeated same-time rejection + monthly limit (3/month)
  const r1 = await callTool('reschedule_session', {
    caller_id: 'P014',
    role: 'parent',
    args: { session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30' },
  });
  assert.equal(r1.status, 200);

  // Repeated same-time rejected
  const dup = await callTool('reschedule_session', {
    caller_id: 'P014',
    role: 'parent',
    args: { session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30' },
  });
  assert.equal(dup.body.error.code, 'invalid_request');

  // 2nd and 3rd reschedules succeed, 4th fails
  const r2 = await callTool('reschedule_session', {
    caller_id: 'P014',
    role: 'parent',
    args: { session_id: 'S005', new_datetime: '2026-12-28T19:00:00+05:30' },
  });
  assert.equal(r2.status, 200);

  const r3 = await callTool('reschedule_session', {
    caller_id: 'P014',
    role: 'parent',
    args: { session_id: 'S005', new_datetime: '2027-01-05T18:00:00+05:30' },
  });
  assert.equal(r3.status, 200);

  const r4 = await callTool('reschedule_session', {
    caller_id: 'P014',
    role: 'parent',
    args: { session_id: 'S005', new_datetime: '2027-01-06T18:00:00+05:30' },
  });
  assert.equal(r4.body.error.code, 'invalid_request');
  assert.equal(readActionLog().length, 3);

  // Verify list_sessions reflects new time
  const afterList = await callTool('list_sessions', {
    caller_id: 'P014',
    role: 'parent',
    args: { student_id: 'ST014', status: 'upcoming' },
  });
  const s005 = afterList.body.data.sessions.find((s) => s.session_id === 'S005');
  assert.equal(s005.start, '2027-01-05T18:00:00+05:30');

  // POST /reset restores original time and clears actions_log.jsonl
  await request(app).post('/reset').send({});
  assert.equal(readActionLog().length, 0);
  const resetList = await callTool('list_sessions', {
    caller_id: 'P014',
    role: 'parent',
    args: { student_id: 'ST014', status: 'upcoming' },
  });
  const s005Reset = resetList.body.data.sessions.find((s) => s.session_id === 'S005');
  assert.equal(s005Reset.start, '2026-12-29T16:30:00+05:30');
});

test('Escalation and feedback: validation, authorization, coach_id derivation, and persistence', async () => {
  const esc = await callTool('escalate_to_coach', {
    caller_id: 'P009',
    role: 'parent',
    args: {
      student_id: 'ST009',
      coach_id: 'C999', // must be ignored; ST009 is assigned to C02
      reason: 'mentor_change',
      summary: 'Timings clash with football practice.',
    },
  });
  assert.equal(esc.status, 200);
  assert.equal(esc.body.data.task.coach_id, 'C02');

  const badEsc = await callTool('escalate_to_coach', {
    caller_id: 'P009',
    role: 'parent',
    args: { student_id: 'ST009', reason: '   ', summary: 'test' },
  });
  assert.equal(badEsc.body.error.code, 'invalid_request');

  const fb = await callTool('log_feedback', {
    caller_id: 'ST010',
    role: 'teen',
    args: { student_id: 'ST010', text: 'Workshop pacing was fast.' },
  });
  assert.equal(fb.status, 200);
  assert.equal(fb.body.data.feedback.student_id, 'ST010');

  const badFb = await callTool('log_feedback', {
    caller_id: 'ST010',
    role: 'teen',
    args: { student_id: 'ST010', text: '' },
  });
  assert.equal(badFb.body.error.code, 'invalid_request');

  const log = readActionLog();
  assert.equal(log.length, 2);
  assert.equal(log[0].tool, 'escalate_to_coach');
  assert.equal(log[1].tool, 'log_feedback');
});

test('Malformed JSON and unknown tool errors do not leak stack traces', async () => {
  const badJson = await request(app)
    .post('/tools/list_students')
    .set('Content-Type', 'application/json')
    .send('{bad json');
  assert.equal(badJson.status, 400);
  assert.equal(badJson.body.ok, false);
  assert.equal(badJson.body.error.code, 'invalid_request');

  const unknownTool = await callTool('delete_everything', {
    caller_id: 'C01',
    role: 'coach',
    args: {},
  });
  assert.equal(unknownTool.status, 404);
  assert.equal(unknownTool.body.error.code, 'not_found');
});

test('DATA_DIR resolves to existing data directory with meta.json', () => {
  assert.ok(fs.existsSync(DATA_DIR));
  assert.ok(fs.existsSync(path.join(DATA_DIR, 'meta.json')));
});

test('Multiple createApp() calls and simulated restart replay actions_log.jsonl', async () => {
  // Perform 2 reschedules, 1 escalation, 1 feedback
  const r1 = await callTool('reschedule_session', {
    caller_id: 'P014',
    role: 'parent',
    args: { session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30' },
  });
  assert.equal(r1.status, 200);

  const r2 = await callTool('reschedule_session', {
    caller_id: 'P014',
    role: 'parent',
    args: { session_id: 'S005', new_datetime: '2026-12-28T19:00:00+05:30' },
  });
  assert.equal(r2.status, 200);

  const esc1 = await callTool('escalate_to_coach', {
    caller_id: 'P009',
    role: 'parent',
    args: { student_id: 'ST009', reason: 'schedule', summary: 'Need evening slot.' },
  });
  assert.equal(esc1.body.data.task.task_id, 'T-0001');

  const fb1 = await callTool('log_feedback', {
    caller_id: 'ST010',
    role: 'teen',
    args: { student_id: 'ST010', text: 'Great mentor!' },
  });
  assert.equal(fb1.body.data.feedback.feedback_id, 'FB-0001');

  // Simulate process restart / multiple createApp() calls
  const app2 = createApp();
  const app3 = createApp();

  // Rescheduled session start time must be preserved
  const sessRes = await request(app2).post('/tools/list_sessions').send({
    caller_id: 'P014',
    role: 'parent',
    args: { student_id: 'ST014', status: 'upcoming' },
  });
  assert.equal(
    sessRes.body.data.sessions.find((s) => s.session_id === 'S005').start,
    '2026-12-28T19:00:00+05:30'
  );

  // Counters reconstructed: next task is T-0002, next feedback is FB-0002
  const esc2 = await request(app3).post('/tools/escalate_to_coach').send({
    caller_id: 'P009',
    role: 'parent',
    args: { student_id: 'ST009', reason: 'followup', summary: 'Second escalation.' },
  });
  assert.equal(esc2.body.data.task.task_id, 'T-0002');

  const fb2 = await request(app3).post('/tools/log_feedback').send({
    caller_id: 'ST010',
    role: 'teen',
    args: { student_id: 'ST010', text: 'Second feedback.' },
  });
  assert.equal(fb2.body.data.feedback.feedback_id, 'FB-0002');

  // Monthly reschedule count preserved: 3rd succeeds, 4th fails
  const r3 = await request(app3).post('/tools/reschedule_session').send({
    caller_id: 'P014',
    role: 'parent',
    args: { session_id: 'S005', new_datetime: '2027-01-05T18:00:00+05:30' },
  });
  assert.equal(r3.status, 200);

  const r4 = await request(app3).post('/tools/reschedule_session').send({
    caller_id: 'P014',
    role: 'parent',
    args: { session_id: 'S005', new_datetime: '2027-01-06T18:00:00+05:30' },
  });
  assert.equal(r4.body.error.code, 'invalid_request');
});

test('Corrupted or incomplete action log lines are skipped without losing valid history', async () => {
  const validLine1 = JSON.stringify({
    timestamp: '2026-12-21T10:00:00+05:30',
    tool: 'reschedule_session',
    caller_id: 'P014',
    role: 'parent',
    student_id: 'ST014',
    session_id: 'S005',
    old_start: '2026-12-29T16:30:00+05:30',
    new_start: '2026-12-28T17:30:00+05:30',
  });
  const incompleteLine = JSON.stringify({ tool: 'reschedule_session', session_id: 'S005' });
  const validLine2 = JSON.stringify({
    timestamp: '2026-12-21T10:00:00+05:30',
    tool: 'escalate_to_coach',
    caller_id: 'P009',
    role: 'parent',
    task_id: 'T-0005',
    student_id: 'ST009',
    coach_id: 'C02',
    reason: 'test',
    summary: 'test',
  });

  fs.writeFileSync(
    ACTIONS_LOG_PATH,
    `${validLine1}\n{not valid json\n${incompleteLine}\n\n${validLine2}\n`,
    'utf8'
  );

  const restartedApp = createApp();
  const sessRes = await request(restartedApp).post('/tools/list_sessions').send({
    caller_id: 'P014',
    role: 'parent',
    args: { student_id: 'ST014', status: 'upcoming' },
  });
  assert.equal(
    sessRes.body.data.sessions.find((s) => s.session_id === 'S005').start,
    '2026-12-28T17:30:00+05:30'
  );

  const escRes = await request(restartedApp).post('/tools/escalate_to_coach').send({
    caller_id: 'P009',
    role: 'parent',
    args: { student_id: 'ST009', reason: 'check', summary: 'Counter after T-0005' },
  });
  assert.equal(escRes.body.data.task.task_id, 'T-0006');
});

test('Action-log write failure rolls back state and does not consume IDs', async () => {
  const originalAppend = store.appendActionLog;
  store.appendActionLog = () => {
    throw new Error('Disk full');
  };

  try {
    const r = await callTool('reschedule_session', {
      caller_id: 'P014',
      role: 'parent',
      args: { session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30' },
    });
    assert.equal(r.status, 500);

    const esc = await callTool('escalate_to_coach', {
      caller_id: 'P009',
      role: 'parent',
      args: { student_id: 'ST009', reason: 'r', summary: 's' },
    });
    assert.equal(esc.status, 500);

    const fb = await callTool('log_feedback', {
      caller_id: 'ST010',
      role: 'teen',
      args: { student_id: 'ST010', text: 'feedback' },
    });
    assert.equal(fb.status, 500);
  } finally {
    store.appendActionLog = originalAppend;
  }

  // Verify session was not mutated and counters were not consumed
  const sessRes = await callTool('list_sessions', {
    caller_id: 'P014',
    role: 'parent',
    args: { student_id: 'ST014', status: 'upcoming' },
  });
  assert.equal(
    sessRes.body.data.sessions.find((s) => s.session_id === 'S005').start,
    '2026-12-29T16:30:00+05:30'
  );

  const escOk = await callTool('escalate_to_coach', {
    caller_id: 'P009',
    role: 'parent',
    args: { student_id: 'ST009', reason: 'r', summary: 's' },
  });
  assert.equal(escOk.body.data.task.task_id, 'T-0001');

  const fbOk = await callTool('log_feedback', {
    caller_id: 'ST010',
    role: 'teen',
    args: { student_id: 'ST010', text: 'feedback' },
  });
  assert.equal(fbOk.body.data.feedback.feedback_id, 'FB-0001');
});

test('Unknown vs unauthorized session_id produce identical forbidden response', async () => {
  const unauthKnown = await callTool('reschedule_session', {
    caller_id: 'P001',
    role: 'parent',
    args: { session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30' },
  });
  const unauthUnknown = await callTool('reschedule_session', {
    caller_id: 'P001',
    role: 'parent',
    args: { session_id: 'S999', new_datetime: '2026-12-28T17:30:00+05:30' },
  });

  assert.equal(unauthKnown.status, 403);
  assert.equal(unauthUnknown.status, 403);
  assert.deepEqual(unauthKnown.body, unauthUnknown.body);
});

test('list_sessions excludes invalid timestamps from upcoming/past and sorts deterministically', async () => {
  const state = store.getState();
  state.sessions.push({
    session_id: 'S998',
    student_id: 'ST001',
    mentor_id: 'M01',
    mentor_name: 'Karan Oberoi',
    type: 'mentor_1on1',
    start: 'not-a-timestamp',
    duration_min: 45,
    status: 'scheduled',
    internal_note: '',
    summary_for_family: '',
  });

  const past = await callTool('list_sessions', {
    caller_id: 'ST001',
    role: 'teen',
    args: { student_id: 'ST001', status: 'past' },
  });
  assert.ok(!past.body.data.sessions.some((s) => s.session_id === 'S998'));

  const upcoming = await callTool('list_sessions', {
    caller_id: 'ST001',
    role: 'teen',
    args: { student_id: 'ST001', status: 'upcoming' },
  });
  assert.ok(!upcoming.body.data.sessions.some((s) => s.session_id === 'S998'));

  const all = await callTool('list_sessions', {
    caller_id: 'ST001',
    role: 'teen',
    args: { student_id: 'ST001' },
  });
  assert.equal(all.body.data.sessions[all.body.data.sessions.length - 1].session_id, 'S998');
});

test('Strict request validation: missing fields, wrong types, unexpected args', async () => {
  const missingRole = await callTool('list_students', { caller_id: 'P001', args: {} });
  assert.equal(missingRole.body.error.code, 'invalid_request');

  const arrayArgs = await callTool('list_students', {
    caller_id: 'P001',
    role: 'parent',
    args: [],
  });
  assert.equal(arrayArgs.body.error.code, 'invalid_request');

  const wrongType = await callTool('list_students', {
    caller_id: 'P001',
    role: 'parent',
    args: { name: 123 },
  });
  assert.equal(wrongType.body.error.code, 'invalid_request');

  const unexpectedArg = await callTool('list_students', {
    caller_id: 'P001',
    role: 'parent',
    args: { extra: 'nope' },
  });
  assert.equal(unexpectedArg.body.error.code, 'invalid_request');

  const unexpectedTopLevel = await callTool('list_students', {
    caller_id: 'P001',
    role: 'parent',
    args: {},
    admin: true,
  });
  assert.equal(unexpectedTopLevel.body.error.code, 'invalid_request');
});

test('Date utilities and reschedule boundaries: timezone offsets, 12h notice, winter break crossing', async () => {
  // Valid ISO-8601 timezone offsets (-14:00 to +14:00)
  assert.notEqual(parseTimestamp('2026-12-28T17:30:00-13:00'), null);
  assert.notEqual(parseTimestamp('2026-12-28T17:30:00-14:00'), null);
  assert.notEqual(parseTimestamp('2026-12-28T17:30:00+14:00'), null);

  // Invalid timezone offsets & calendar boundaries
  assert.equal(parseTimestamp('2026-12-28T17:30:00+25:00'), null);
  assert.equal(parseTimestamp('2026-12-28T17:30:00+14:30'), null);
  assert.equal(parseTimestamp('2026-12-28T17:30:00-14:30'), null);
  assert.equal(parseTimestamp('2026-12-28T17:30:00-15:00'), null);
  assert.equal(parseTimestamp('2026-02-29T10:00:00+05:30'), null); // 2026 not leap year
  assert.equal(parseProgressDate('31/04/2026'), null);

  // Interval overlap check catches multi-day intervals spanning winter break
  assert.equal(
    overlapsWinterBreak(
      parseTimestamp('2026-12-29T20:00:00+05:30'),
      parseTimestamp('2027-01-04T02:00:00+05:30')
    ),
    true
  );
  // Touching boundaries without overlapping are allowed
  assert.equal(
    overlapsWinterBreak(
      parseTimestamp('2026-12-29T23:15:00+05:30'),
      parseTimestamp('2026-12-30T00:00:00+05:30')
    ),
    false
  );
  assert.equal(
    overlapsWinterBreak(
      parseTimestamp('2027-01-04T00:00:00+05:30'),
      parseTimestamp('2027-01-04T00:45:00+05:30')
    ),
    false
  );

  // Exactly 12 hours notice (meta.now = 2026-12-21T10:00:00+05:30 -> 22:00:00+05:30)
  const state = store.getState();
  const s005 = state.sessions.find((s) => s.session_id === 'S005');
  s005.start = '2026-12-21T22:00:00+05:30';
  const exact12h = await callTool('reschedule_session', {
    caller_id: 'P014',
    role: 'parent',
    args: { session_id: 'S005', new_datetime: '2026-12-29T23:15:00+05:30' },
  });
  // Ends at 2026-12-30T00:00:00+05:30 (exactly when winter break begins) -> allowed
  assert.equal(exact12h.status, 200);

  // Winter-break boundary-crossing session (starts Dec 29 23:30 IST, 45m -> ends Dec 30 00:15 IST)
  const crossing = await callTool('reschedule_session', {
    caller_id: 'P014',
    role: 'parent',
    args: { session_id: 'S005', new_datetime: '2026-12-29T23:30:00+05:30' },
  });
  assert.equal(crossing.body.error.code, 'invalid_request');

  // First valid time after winter break (Jan 4 00:00 IST)
  const afterBreak = await callTool('reschedule_session', {
    caller_id: 'P014',
    role: 'parent',
    args: { session_id: 'S005', new_datetime: '2027-01-04T00:00:00+05:30' },
  });
  assert.equal(afterBreak.status, 200);
});

test('Repeated reset and repeated startup remain consistent', async () => {
  await callTool('log_feedback', {
    caller_id: 'ST010',
    role: 'teen',
    args: { student_id: 'ST010', text: 'First' },
  });
  await request(app).post('/reset').send({});
  await request(app).post('/reset').send({});
  assert.equal(readActionLog().length, 0);

  const appReloaded = createApp();
  const fb = await request(appReloaded).post('/tools/log_feedback').send({
    caller_id: 'ST010',
    role: 'teen',
    args: { student_id: 'ST010', text: 'After double reset' },
  });
  assert.equal(fb.body.data.feedback.feedback_id, 'FB-0001');
});

test('Replay rejects mismatched student/session, nonexistent session, invalid timestamps, and stale old_start', async () => {
  const mismatchedStudent = JSON.stringify({
    timestamp: '2026-12-21T10:00:00+05:30',
    tool: 'reschedule_session',
    caller_id: 'P001',
    role: 'parent',
    student_id: 'ST001', // S005 belongs to ST014
    session_id: 'S005',
    old_start: '2026-12-29T16:30:00+05:30',
    new_start: '2026-12-28T17:00:00+05:30',
  });
  const nonexistentSession = JSON.stringify({
    timestamp: '2026-12-21T10:00:00+05:30',
    tool: 'reschedule_session',
    caller_id: 'P014',
    role: 'parent',
    student_id: 'ST014',
    session_id: 'S999',
    old_start: '2026-12-29T16:30:00+05:30',
    new_start: '2026-12-28T17:00:00+05:30',
  });
  const invalidTimestamp = JSON.stringify({
    timestamp: '2026-12-21T10:00:00', // naive
    tool: 'reschedule_session',
    caller_id: 'P014',
    role: 'parent',
    student_id: 'ST014',
    session_id: 'S005',
    old_start: '2026-12-29T16:30:00+05:30',
    new_start: '2026-12-28T17:00:00+05:30',
  });
  const invalidNewStart = JSON.stringify({
    timestamp: '2026-12-21T10:00:00+05:30',
    tool: 'reschedule_session',
    caller_id: 'P014',
    role: 'parent',
    student_id: 'ST014',
    session_id: 'S005',
    old_start: '2026-12-29T16:30:00+05:30',
    new_start: '2026-12-28T17:00:00', // naive
  });
  const validFirstMove = JSON.stringify({
    timestamp: '2026-12-21T10:00:00+05:30',
    tool: 'reschedule_session',
    caller_id: 'P014',
    role: 'parent',
    student_id: 'st014', // case-insensitive check
    session_id: 'S005',
    old_start: '2026-12-29T16:30:00+05:30',
    new_start: '2026-12-28T17:30:00+05:30',
  });
  const staleOldStart = JSON.stringify({
    timestamp: '2026-12-21T10:00:00+05:30',
    tool: 'reschedule_session',
    caller_id: 'P014',
    role: 'parent',
    student_id: 'ST014',
    session_id: 'S005',
    old_start: '2026-12-29T16:30:00+05:30', // stale! current is 2026-12-28T17:30:00+05:30
    new_start: '2026-12-28T19:00:00+05:30',
  });
  const validSecondMove = JSON.stringify({
    timestamp: '2026-12-21T10:00:00+05:30',
    tool: 'reschedule_session',
    caller_id: 'P014',
    role: 'parent',
    student_id: 'ST014',
    session_id: 'S005',
    old_start: '2026-12-28T17:30:00+05:30',
    new_start: '2026-12-28T18:30:00+05:30',
  });

  fs.writeFileSync(
    ACTIONS_LOG_PATH,
    [
      mismatchedStudent,
      nonexistentSession,
      invalidTimestamp,
      invalidNewStart,
      validFirstMove,
      staleOldStart,
      validSecondMove,
    ].join('\n') + '\n',
    'utf8'
  );

  const replayedApp = createApp();

  // Only validFirstMove and validSecondMove should apply
  const sessRes = await request(replayedApp).post('/tools/list_sessions').send({
    caller_id: 'P014',
    role: 'parent',
    args: { student_id: 'ST014', status: 'upcoming' },
  });
  assert.equal(
    sessRes.body.data.sessions.find((s) => s.session_id === 'S005').start,
    '2026-12-28T18:30:00+05:30'
  );

  // Reschedule count for ST014 should be 2 (not inflated by invalid lines), so 3rd succeeds and 4th fails
  const third = await request(replayedApp).post('/tools/reschedule_session').send({
    caller_id: 'P014',
    role: 'parent',
    args: { session_id: 'S005', new_datetime: '2027-01-05T18:00:00+05:30' },
  });
  assert.equal(third.status, 200);

  const fourth = await request(replayedApp).post('/tools/reschedule_session').send({
    caller_id: 'P014',
    role: 'parent',
    args: { session_id: 'S005', new_datetime: '2027-01-06T18:00:00+05:30' },
  });
  assert.equal(fourth.body.error.code, 'invalid_request');
});

test('Replay ignores invalid escalation/feedback entries without consuming IDs', async () => {
  const invalidEntries = [
    // Bad task ID format
    JSON.stringify({
      timestamp: '2026-12-21T10:00:00+05:30',
      tool: 'escalate_to_coach',
      task_id: 'TASK-99',
      student_id: 'ST009',
      coach_id: 'C02',
      reason: 'r',
      summary: 's',
    }),
    // Missing summary
    JSON.stringify({
      timestamp: '2026-12-21T10:00:00+05:30',
      tool: 'escalate_to_coach',
      task_id: 'T-0010',
      student_id: 'ST009',
      coach_id: 'C02',
      reason: 'r',
    }),
    // Invalid timestamp on escalation
    JSON.stringify({
      timestamp: 'not-a-timestamp',
      tool: 'escalate_to_coach',
      task_id: 'T-0011',
      student_id: 'ST009',
      coach_id: 'C02',
      reason: 'r',
      summary: 's',
    }),
    // Bad feedback ID format
    JSON.stringify({
      timestamp: '2026-12-21T10:00:00+05:30',
      tool: 'log_feedback',
      feedback_id: 'FEED-99',
      student_id: 'ST010',
      text: 'hi',
    }),
    // Missing text
    JSON.stringify({
      timestamp: '2026-12-21T10:00:00+05:30',
      tool: 'log_feedback',
      feedback_id: 'FB-0010',
      student_id: 'ST010',
      text: '   ',
    }),
    // Nonexistent student on escalation
    JSON.stringify({
      timestamp: '2026-12-21T10:00:00+05:30',
      tool: 'escalate_to_coach',
      task_id: 'T-0012',
      student_id: 'ST999',
      coach_id: 'C02',
      reason: 'r',
      summary: 's',
    }),
    // Nonexistent coach on escalation
    JSON.stringify({
      timestamp: '2026-12-21T10:00:00+05:30',
      tool: 'escalate_to_coach',
      task_id: 'T-0013',
      student_id: 'ST009',
      coach_id: 'C99',
      reason: 'r',
      summary: 's',
    }),
    // Mismatched coach on escalation (ST009 is assigned to C02, not C01)
    JSON.stringify({
      timestamp: '2026-12-21T10:00:00+05:30',
      tool: 'escalate_to_coach',
      task_id: 'T-0014',
      student_id: 'ST009',
      coach_id: 'C01',
      reason: 'r',
      summary: 's',
    }),
    // Nonexistent student on feedback
    JSON.stringify({
      timestamp: '2026-12-21T10:00:00+05:30',
      tool: 'log_feedback',
      feedback_id: 'FB-0011',
      student_id: 'ST999',
      text: 'valid text',
    }),
  ];

  fs.writeFileSync(ACTIONS_LOG_PATH, invalidEntries.join('\n') + '\n', 'utf8');

  const replayedApp = createApp();
  const esc = await request(replayedApp).post('/tools/escalate_to_coach').send({
    caller_id: 'P009',
    role: 'parent',
    args: { student_id: 'ST009', reason: 'r', summary: 's' },
  });
  assert.equal(esc.body.data.task.task_id, 'T-0001');

  const fb = await request(replayedApp).post('/tools/log_feedback').send({
    caller_id: 'ST010',
    role: 'teen',
    args: { student_id: 'ST010', text: 'first valid feedback' },
  });
  assert.equal(fb.body.data.feedback.feedback_id, 'FB-0001');
});

test('Empty initial action log starts counters at T-0001 and FB-0001', async () => {
  fs.writeFileSync(ACTIONS_LOG_PATH, '', 'utf8');
  const freshApp = createApp();

  const esc = await request(freshApp).post('/tools/escalate_to_coach').send({
    caller_id: 'P009',
    role: 'parent',
    args: { student_id: 'ST009', reason: 'init', summary: 'First task.' },
  });
  assert.equal(esc.body.data.task.task_id, 'T-0001');

  const fb = await request(freshApp).post('/tools/log_feedback').send({
    caller_id: 'ST010',
    role: 'teen',
    args: { student_id: 'ST010', text: 'First feedback.' },
  });
  assert.equal(fb.body.data.feedback.feedback_id, 'FB-0001');
});