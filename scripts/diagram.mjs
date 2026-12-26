import { URL } from 'node:url';
// Run after npm run build. Only geometry is hand placed. Table definitions,
// cardinality and key labels come from a fresh SQLite database.
import { writeFileSync } from 'node:fs';
import { openDatabase } from '../dist/database/store.js';
import assert from 'node:assert/strict';
const db = openDatabase(':memory:');
const coords = {
  grades: [40, 425],
  assignments: [490, 115],
  quizzes: [490, 675],
  courses: [940, 412],
  materials: [1390, 115],
  notifications: [1390, 500],
  sync_status: [1390, 830],
  forums: [940, 920],
  discussions: [490, 1000],
  preferences: [40, 1000],
};
const routes = {
  'grades.assignments': [
    [370, 510],
    [410, 510],
    [410, 205],
    [490, 205],
  ],
  'grades.quizzes': [
    [370, 640],
    [410, 640],
    [410, 800],
    [490, 800],
  ],
  'grades.courses': [
    [370, 575],
    [940, 575],
  ],
  'assignments.courses': [
    [820, 205],
    [875, 205],
    [875, 475],
    [940, 475],
  ],
  'quizzes.courses': [
    [820, 800],
    [875, 800],
    [875, 640],
    [940, 640],
  ],
  'materials.courses': [
    [1390, 240],
    [1315, 240],
    [1315, 465],
    [1270, 465],
  ],
  'notifications.courses': [
    [1390, 565],
    [1270, 565],
  ],
  'sync_status.courses': [
    [1390, 940],
    [1345, 940],
    [1345, 635],
    [1270, 635],
  ],
  'forums.courses': [
    [1105, 920],
    [1105, 682],
  ],
  'discussions.forums': [
    [820, 1065],
    [940, 1065],
  ],
};
const svg = [
  `<svg xmlns="http://www.w3.org/2000/svg" width="1760" height="1320" viewBox="0 0 1760 1320" role="img" aria-labelledby="title">
<title id="title">Moodle ISEP • Modelo relacional SQLite</title>
<style>text{font-family:Arial,sans-serif;fill:#162c3f}.field{font-family:Consolas,monospace;font-size:15px}.key{font-size:12px;font-weight:bold;fill:#95520b}.type{font-size:13px;fill:#485661}.head{font-size:19px;font-weight:bold}.small{font-size:15px;fill:#455767}</style>
<rect width="100%" height="100%" fill="#f7f8fa"/>
<text x="40" y="52" font-size="30" font-weight="bold">Moodle ISEP  /  Modelo relacional</text>
<text x="40" y="79" class="small">SQLite   ·   Uma base de dados por aluno   ·   Datas em TEXT (ISO 8601)   ·   Booleanos em INTEGER (0 ou 1)</text>
<text x="1720" y="53" text-anchor="end" font-size="18" font-weight="bold">10 TABELAS   /   10 RELAÇÕES</text>
<text x="1720" y="79" text-anchor="end" class="small">PK   Chave primária     FK   Chave estrangeira     U   Único     ?   Aceita NULL</text>`,
];
function marker([x, y], [a, b], kind) {
  const angle = (Math.atan2(b - y, a - x) * 180) / Math.PI;
  return `<g transform="translate(${x} ${y}) rotate(${angle})" stroke="#38556b" stroke-width="2" fill="#f7f8fa">${kind === 'many' ? '<path fill="none" d="M0 -9 L15 0 L0 9"/>' : '<path d="M8 -9 V9"/>'}${kind === 'one' ? '<path d="M17 -9 V9"/>' : '<circle cx="23" cy="0" r="6"/>'}</g>`;
}
const tables = db
  .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")
  .all();
assert.deepEqual(tables.map((t) => t.name).sort(), Object.keys(coords).sort());
const boxes = [];
const seen = new Set();
for (const { name } of tables) {
  const [x, y] = coords[name];
  const fields = db.prepare('SELECT * FROM pragma_table_info(?)').all(name);
  const fks = db.prepare('SELECT * FROM pragma_foreign_key_list(?)').all(name);
  const height = 46 + 28 * fields.length;
  const single = new Set();
  for (const index of db
    .prepare('SELECT name FROM pragma_index_list(?) WHERE "unique"=1 AND partial=0')
    .all(name)) {
    const cols = db.prepare('SELECT name FROM pragma_index_info(?)').all(index.name);
    if (cols.length === 1) single.add(cols[0].name);
  }
  if (name === 'courses') assert.equal(y + height, routes['forums.courses'][1][1]);
  for (const parent of new Set(fks.map((f) => f.table))) {
    const key = name + '.' + parent;
    const points = routes[key];
    assert.ok(points, key);
    seen.add(key);
    const optional = fks
      .filter((f) => f.table === parent)
      .some((f) => !fields.find((c) => c.name === f.from).notnull);
    svg.push(
      `<polyline points="${points.join(' ')}" fill="none" stroke="#38556b" stroke-width="2" stroke-linejoin="round"/>`,
      marker(points[0], points[1], 'many'),
      marker(points.at(-1), points.at(-2), optional ? 'optional' : 'one'),
    );
  }
  boxes.push(
    `<g transform="translate(${x} ${y})"><rect width="330" height="${height}" rx="10" fill="#fff3e1" stroke="#7b5936" stroke-width="1.5"/><path d="M1 41 V10 Q1 1 10 1 H320 Q329 1 329 10 V41Z" fill="#f5b871"/><text x="165" y="27" text-anchor="middle" class="head">${name}</text>`,
  );
  for (const [i, c] of fields.entries()) {
    const line = 42 + 28 * i;
    const role = c.pk
      ? 'PK'
      : fks.some((f) => f.from === c.name)
        ? 'FK'
        : single.has(c.name)
          ? 'U'
          : '';
    boxes.push(
      `<path d="M1 ${line} H329" stroke="#e5c7a2"/><text x="12" y="${line + 19}" class="key">${role}</text><text x="48" y="${line + 19}" class="field">${c.name}</text><text x="222" y="${line + 19}" class="type">${c.type}</text><text x="308" y="${line + 19}" class="key">${!c.pk && !c.notnull ? '?' : ''}</text>`,
    );
  }
  boxes.push('</g>');
}
assert.equal(seen.size, Object.keys(routes).length);
svg.push(...boxes, `<text x="40" y="1147" class="head">Cardinalidade</text>`);
for (const [i, [kind, label]] of [
  ['one', 'Exatamente um'],
  ['optional', 'Zero ou um'],
  ['many', 'Zero ou vários'],
].entries()) {
  const y = 1180 + 34 * i;
  svg.push(
    `<path d="M40 ${y} h65" stroke="#38556b" stroke-width="2"/>`,
    marker([40, y], [105, y], kind),
    `<text x="125" y="${y + 5}" class="small">${label}</text>`,
  );
}
svg.push(`<text x="940" y="1160" class="head">Regras de integridade</text>
<text x="940" y="1196" class="small">Uma nota pode referir um trabalho ou um questionário da mesma cadeira, ou nenhum deles.</text>
<text x="940" y="1226" class="small">Em sync_status, cada categoria tem um registo por cadeira e, no máximo, um registo global.</text>
<text x="940" y="1256" class="small">As preferências aplicam-se à base de dados inteira.</text></svg>`);
db.close();
writeFileSync(new URL('../docs/modelo-relacional.svg', import.meta.url), svg.join('\n') + '\n');
