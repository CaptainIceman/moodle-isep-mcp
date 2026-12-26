import { it, expect } from 'vitest';
import { connect, textOf } from '../helpers/mcp.js';
import { json, mockFetch } from '../helpers/mockFetch.js';
import { SITE_INFO, COURSES } from '../fixtures/courses.js';
import { ASSIGNMENTS, NOW, ts } from '../fixtures/deadlines.js';

const submission = 'mod_assign_get_submission_status';
const items = 'gradereport_user_get_grade_items';
const overview = 'gradereport_overview_get_course_grades';
const attempts = 'mod_quiz_get_user_attempts';
const contents = 'core_course_get_contents';
const denied = {
  exception: 'moodle_exception',
  errorcode: 'nopermissions',
  message: 'Sem permissão',
};
async function setup(responses: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = {
    core_enrol_get_users_courses: COURSES,
    mod_assign_get_assignments: ASSIGNMENTS,
    core_calendar_get_action_events_by_timesort: { events: [] },
    ...responses,
  };
  const { fetch, requests } = mockFetch([], (req) => {
    const fn = req.body.get('wsfunction') ?? '';
    if (fn === 'core_webservice_get_site_info')
      return json({ ...SITE_INFO, functions: Object.keys(data).map((name) => ({ name })) });
    return json(data[fn] ?? denied);
  });
  const { client } = await connect(fetch, { now: () => NOW });
  return {
    requests,
    run: (name: string, args: Record<string, unknown> = { cadeira: 'arqcp' }) =>
      client.callTool({ name, arguments: args }),
  };
}
it.each([
  ['submitted', 'entregue'],
  ['draft', 'rascunho'],
  ['new', 'por_entregar'],
  ['other', 'desconhecido'],
])('reports %s independently of lateness', async (status, estado) => {
  const { run } = await setup({
    [submission]: { lastattempt: { submission: { status, timemodified: ts(NOW.toISOString()) } } },
  });
  const r = await run('estado_entregas');
  expect(r.structuredContent).toMatchObject({
    entregas: expect.arrayContaining([
      expect.objectContaining({
        trabalho_id: 3,
        estado,
        atrasado: estado === 'desconhecido' ? null : true,
      }),
      expect.objectContaining({ trabalho_id: 2, atrasado: null }),
    ]),
  });
});
it('does not request unadvertised functions and keeps unknown deadlines', async () => {
  const { run, requests } = await setup();
  const r = await run('prazos', { cadeira: 'arqcp', filtro: 'pendentes' });
  expect(r.structuredContent).toMatchObject({
    resultados_parciais: true,
    prazos: [{ estado: 'desconhecido' }],
  });
  expect(textOf(r)).toContain('desconhecido');
  expect(requests.some((r) => r.body.get('wsfunction') === submission)).toBe(false);
  expect((await run('notas')).isError).toBe(true);
});
it('looks backwards for overdue work and respects extensions', async () => {
  const { run } = await setup({
    [submission]: { lastattempt: { submission: { status: 'draft' } } },
  });
  expect(
    (await run('prazos', { filtro: 'atrasados', cadeira: 'arqcp' })).structuredContent,
  ).toMatchObject({ prazos: [{ trabalho_id: 3, atrasado: true }] });
  const extended = await setup({
    [submission]: {
      lastattempt: { submission: { status: 'draft' }, extensionduedate: ts('2026-11-25T10:00Z') },
    },
  });
  expect(
    (await extended.run('prazos', { filtro: 'atrasados', cadeira: 'arqcp' })).structuredContent,
  ).toMatchObject({ prazos: [] });
});
it('handles denied access without inventing a submission', async () => {
  const { run } = await setup({ [submission]: denied, [items]: denied });
  expect((await run('estado_entregas')).structuredContent).toMatchObject({
    resultados_parciais: true,
  });
  expect((await run('notas')).isError).toBe(true);
});
it('keeps zero grades and suppresses hidden or missing marks', async () => {
  const { run } = await setup({
    [items]: {
      usergrades: [
        {
          userid: 4242,
          courseid: 101,
          gradeitems: [
            { itemname: 'A', gradeformatted: '0,00', graderaw: 0 },
            { itemname: 'B', gradeishidden: true, gradeformatted: '17,33', graderaw: 17.33 },
            { itemname: 'C', gradeformatted: '-' },
          ],
        },
      ],
    },
  });
  const r = await run('notas');
  expect(r.structuredContent).toMatchObject({
    notas: [{ nota: '0,00' }, { nota: null }, { nota: null }],
  });
  expect(JSON.stringify(r)).not.toContain('17,33');
});
it('limits overview grades to visible courses', async () => {
  const { run } = await setup({
    [overview]: {
      grades: [
        { courseid: 101, grade: '15' },
        { courseid: 106, grade: '18' },
      ],
    },
  });
  expect((await run('notas', {})).structuredContent).toMatchObject({ notas: [{ nota: '15' }] });
});
it('uses the quiz instance id and only returns own attempts', async () => {
  const { run, requests } = await setup({
    [contents]: [{ id: 1, modules: [{ id: 12, instance: 42, name: 'Q', modname: 'quiz' }] }],
    [attempts]: {
      attempts: [
        { id: 1, userid: 4242, attempt: 1, state: 'finished' },
        { id: 2, userid: 1, attempt: 2, state: 'inprogress' },
      ],
    },
  });
  expect((await run('tentativas_questionarios')).structuredContent).toMatchObject({
    questionarios: [{ questionario_id: 42, tentativas: [{ numero: 1, estado: 'finished' }] }],
  });
  expect(requests.at(-1)?.body.get('quizid')).toBe('42');
});

it('moves the deadline into the effective window when Moodle confirms an extension', async () => {
  const extension = '2026-11-25T10:00:00Z';
  const { run } = await setup({
    [submission]: {
      lastattempt: { submission: { status: 'draft' }, extensionduedate: ts(extension) },
    },
  });
  const res = await run('prazos', {
    cadeira: 'arqcp',
    filtro: 'pendentes',
    periodo: 'intervalo',
    inicio: '2026-11-25',
    fim: '2026-11-25',
  });
  expect(res.structuredContent).toMatchObject({
    prazos: expect.arrayContaining([
      expect.objectContaining({ trabalho_id: 3, timestamp: ts(extension), atrasado: false }),
    ]),
  });
});
it('excludes submitted work from both filters and leaves plain queries alone', async () => {
  const { run, requests } = await setup({
    [submission]: {
      lastattempt: { submission: { status: 'submitted', timemodified: ts(NOW.toISOString()) } },
    },
  });
  await run('prazos');
  expect(requests.some((r) => r.body.get('wsfunction') === submission)).toBe(false);
  for (const filtro of ['atrasados', 'pendentes']) {
    const res = await run('prazos', { cadeira: 'arqcp', filtro });
    expect(res.structuredContent).toMatchObject({ prazos: [], resultados_parciais: false });
  }
});
it('does not report a hidden-by-date grade or another student’s grades', async () => {
  const { run } = await setup({
    [items]: {
      usergrades: [
        {
          userid: 4242,
          courseid: 101,
          gradeitems: [{ itemname: 'Exam', gradeformatted: '12,77', gradehiddenbydate: true }],
        },
        { userid: 5, courseid: 101, gradeitems: [{ itemname: 'Other', gradeformatted: '18,99' }] },
      ],
    },
  });
  const r = await run('notas');
  expect(r.structuredContent).toMatchObject({ notas: [{ nota: null }] });
  expect(JSON.stringify(r)).not.toMatch(/12,77|18,99/);
});
it('rejects invalid tokens even when reading individual submissions', async () => {
  const { run } = await setup({ [submission]: { ...denied, errorcode: 'invalidtoken' } });
  expect((await run('estado_entregas')).isError).toBe(true);
});
it('distinguishes a failed quiz request from no attempts', async () => {
  const { run } = await setup({
    [contents]: [{ id: 1, modules: [{ id: 12, instance: 42, name: 'Q', modname: 'quiz' }] }],
    [attempts]: denied,
  });
  expect((await run('tentativas_questionarios')).structuredContent).toMatchObject({
    resultados_parciais: true,
    questionarios: [{ tentativas: null }],
  });
});
it('rejects malformed grade reports', async () => {
  const { run } = await setup({ [items]: { usergrades: 'invalid' } });
  expect((await run('notas')).isError).toBe(true);
});
it('treats ambiguous or incomplete submissions as unknown', async () => {
  const { run } = await setup({
    [submission]: {
      lastattempt: {
        teamsubmission: { status: 'submitted' },
        submissiongroupmemberswhoneedtosubmit: [23],
      },
    },
  });
  expect((await run('estado_entregas')).structuredContent).toMatchObject({
    resultados_parciais: true,
  });
});

it('reports warnings without treating missing quiz results as zero attempts', async () => {
  const { run } = await setup({
    [contents]: [{ id: 1, modules: [{ id: 12, instance: 42, name: 'Q', modname: 'quiz' }] }],
    [attempts]: { warnings: [{ warningcode: 'denied' }], attempts: [] },
  });
  expect((await run('tentativas_questionarios')).structuredContent).toMatchObject({
    resultados_parciais: true,
    questionarios: [{ tentativas: null }],
  });
  expect(
    (await run('tentativas_questionarios', { cadeira: 'arqcp', questionario_id: 100 })).isError,
  ).toBe(true);
});
it('does not interpret missing submissions or disabled uploads as pending', async () => {
  for (const lastattempt of [{}, { submissionsenabled: false, submission: { status: 'new' } }]) {
    const { run } = await setup({ [submission]: { lastattempt } });
    expect((await run('estado_entregas')).structuredContent).toMatchObject({
      resultados_parciais: true,
      entregas: expect.arrayContaining([
        expect.objectContaining({ estado: 'desconhecido', atrasado: null }),
      ]),
    });
  }
});

it.each([null, '0'])(
  'retains the submission when extensionduedate is %s',
  async (extensionduedate) => {
    const { run } = await setup({
      [submission]: { lastattempt: { extensionduedate, submission: { status: 'submitted' } } },
    });
    expect((await run('estado_entregas')).structuredContent).toMatchObject({
      resultados_parciais: false,
      entregas: expect.arrayContaining([
        expect.objectContaining({ estado: 'entregue', prorrogacao: null }),
      ]),
    });
  },
);
