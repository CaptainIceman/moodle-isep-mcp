import { URL } from 'node:url';
// Run after npm run build. Only geometry is hand placed. Table definitions,
// cardinality and key labels come from a fresh SQLite database.
import { writeFileSync } from 'node:fs';
import { openDatabase } from '../dist/database/store.js';
import assert from 'node:assert/strict';
const db = openDatabase(':memory:');
const coords = {
  grades: [40, 220],
  activities: [490, 135],
  courses: [940, 412],
  materials: [1390, 115],
  document_pages: [940, 115],
  notifications: [1390, 655],
  sync_status: [1390, 980],
  forums: [940, 848],
  discussions: [490, 805],
  preferences: [40, 775],
};
const routes = {
  'document_pages.materials': [
    [1270, 184],
    [1390, 184],
  ],
  'grades.activities': [
    [370, 333],
    [490, 333],
  ],
  'activities.courses': [
    [820, 480],
    [940, 480],
  ],
  'materials.courses': [
    [1390, 240],
    [1315, 240],
    [1315, 465],
    [1270, 465],
  ],
  'notifications.courses': [
    [1390, 724],
    [1300, 724],
    [1300, 565],
    [1270, 565],
  ],
  'sync_status.courses': [
    [1390, 1049],
    [1345, 1049],
    [1345, 601],
    [1270, 601],
  ],
  'forums.courses': [
    [1105, 848],
    [1105, 626],
  ],
  'discussions.forums': [
    [820, 960],
    [940, 960],
  ],
};
const svg = [
  `<svg xmlns="http://www.w3.org/2000/svg" width="1760" height="1380" viewBox="0 0 1760 1380" xml:lang="en" role="img" aria-labelledby="title">
<title id="title">Moodle ISEP • SQLite relational model</title>
<style>text{font-family:Arial,sans-serif;fill:#162c3f}.field{font-family:Consolas,monospace;font-size:15px}.key{font-size:12px;font-weight:bold;fill:#95520b}.type{font-size:13px;fill:#485661}.head{font-size:19px;font-weight:bold}.small{font-size:15px;fill:#455767}</style>
<rect width="100%" height="100%" fill="#f7f8fa"/>
<text x="40" y="52" font-size="30" font-weight="bold">Moodle ISEP  /  Relational model</text>
<text x="40" y="79" class="small">SQLite   ·   One database per student   ·   Dates stored as ISO 8601 text   ·   downloaded_modified in Unix seconds</text>
<text x="1720" y="53" text-anchor="end" font-size="18" font-weight="bold">${Object.keys(coords).length} TABLES   /   ${Object.keys(routes).length} RELATIONSHIPS</text>
<text x="1720" y="79" text-anchor="end" class="small">PK   Primary key     FK   Foreign key     U   Unique     ?   Nullable</text>`,
];
function marker([x, y], [a, b], kind) {
  const angle = (Math.atan2(b - y, a - x) * 180) / Math.PI;
  return `<g transform="translate(${x} ${y}) rotate(${angle})" stroke="#38556b" stroke-width="2" fill="#f7f8fa">${kind === 'many' ? '<path fill="none" d="M0 -9 L15 0 L0 9"/>' : '<path d="M8 -9 V9"/>'}${kind === 'one' ? '<path d="M17 -9 V9"/>' : '<circle cx="23" cy="0" r="6"/>'}</g>`;
}
const tables = db
  .prepare(
    "SELECT name FROM pragma_table_list WHERE schema='main' AND type='table' AND name NOT LIKE 'sqlite_%'",
  )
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
svg.push(...boxes, `<text x="40" y="990" class="head">Cardinality</text>`);
for (const [i, [kind, label]] of [
  ['one', 'Exactly one'],
  ['optional', 'Zero or one'],
  ['many', 'Zero or more'],
].entries()) {
  const y = 1025 + 34 * i;
  svg.push(
    `<path d="M40 ${y} h65" stroke="#38556b" stroke-width="2"/>`,
    marker([40, y], [105, y], kind),
    `<text x="125" y="${y + 5}" class="small">${label}</text>`,
  );
}
svg.push(`<text x="940" y="305" class="head">Document pages</text>
<text x="940" y="333" class="small">Each PDF page or slide is numbered from 1.</text>
<text x="940" y="357" class="small">Page numbers are unique within each file.</text>
<text x="40" y="1270" class="head">Activity types</text>
<text x="40" y="1306" class="small">assignment · quiz · exam · test · presentation · manual</text>
<text x="40" y="1336" class="small">Together, course_id, type and moodle_id identify an imported activity.</text>
<text x="940" y="1260" class="head">Integrity constraints</text>
<text x="940" y="1296" class="small">Each grade belongs to an activity, which identifies the course.</text>
<text x="940" y="1326" class="small">Each source in sync_status has at most one record per course and one global record.</text>
<text x="940" y="1356" class="small">Preferences apply to the entire database.</text></svg>`);
const definitions = [
  ['pending_activities', 'Pending activities', 'activities · courses'],
  ['upcoming_deadlines', 'Upcoming deadlines in date order', 'pending_activities'],
  ['course_grades', 'Grades by course and activity', 'grades · activities · courses'],
  ['unread_notifications', 'Unread notifications', 'notifications'],
  [
    'removed_items',
    'Items marked as removed during sync',
    'courses · activities · grades · materials',
    'forums · discussions',
  ],
];
const names = db.prepare("SELECT name FROM sqlite_schema WHERE type='view'").all();
assert.deepEqual(names.map((v) => v.name).sort(), definitions.map(([name]) => name).sort());
const views = [
  `<svg xmlns="http://www.w3.org/2000/svg" width="1260" height="925" viewBox="0 0 1260 925" xml:lang="en" role="img" aria-labelledby="title">
<title id="title">Moodle ISEP · SQLite views</title>
<style>text{font-family:Arial,sans-serif;fill:#162c3f}.field{font-family:Consolas,monospace;font-size:17px}.head{font-size:21px;font-weight:bold}.small{font-size:16px;fill:#365b61}</style>
<rect width="100%" height="100%" fill="#f7f8fa"/>
<text x="40" y="52" font-size="30" font-weight="bold">Moodle ISEP  /  SQLite views</text>
<text x="40" y="84" class="small">Each view queries the current data. Its sources appear at the bottom of the card.</text>
<text x="1220" y="52" text-anchor="end" class="head">${names.length} VIEWS</text>`,
];
for (const [i, [name, label, ...sources]] of definitions.entries()) {
  const fields = db.prepare('SELECT name FROM pragma_table_info(?)').all(name);
  const x = i < 3 ? 40 + i * 405 : 242 + (i - 3) * 405;
  const y = i < 3 ? 120 : 520;
  views.push(`<g transform="translate(${x} ${y})">
 <rect width="370" height="370" rx="12" fill="#fff" stroke="#226b68"/>
 <path d="M1 78 V12 Q1 1 12 1 H358 Q369 1 369 12 V78Z" fill="#d9f1ee"/>
 <text x="20" y="32" class="head">${name}</text>
 <text x="20" y="60" class="small">${label}</text>
 ${fields.map((f, j) => `<text x="20" y="${104 + j * 25}" class="field">${f.name}</text>`).join('')}
 <path d="M20 302 H350" stroke="#aed5d1"/>
 ${sources.map((s, j) => `<text x="20" y="${330 + j * 22}" class="small">${s}</text>`).join('')}
 </g>`);
}
views.push('</svg>');
writeFileSync(new URL('../docs/vistas.svg', import.meta.url), views.join('\n') + '\n');
db.close();
writeFileSync(new URL('../docs/modelo-relacional.svg', import.meta.url), svg.join('\n') + '\n');
