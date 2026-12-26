import { migrateV6 } from './triggers.js';
const activityTables = `CREATE TABLE activities (
 id INTEGER PRIMARY KEY,
 course_id INTEGER NOT NULL REFERENCES courses(id),
 moodle_id INTEGER,
 type TEXT NOT NULL CHECK(type IN ('assignment','quiz','exam','test','presentation','manual')),
 name TEXT NOT NULL,
 description TEXT,
 opens_at TEXT,
 due_date TEXT,
 cutoff_date TEXT,
 extension_date TEXT,
 status TEXT,
 submitted_at TEXT,
 attempts_count INTEGER CHECK(attempts_count>=0),
 removed_at TEXT,
 CHECK(type NOT IN ('assignment','quiz') OR moodle_id IS NOT NULL),
 UNIQUE(course_id,type,moodle_id)
) STRICT;

CREATE TABLE grades (
 id INTEGER PRIMARY KEY,
 activity_id INTEGER NOT NULL REFERENCES activities(id),
 name TEXT NOT NULL,
 grade REAL,
 max_grade REAL,
 weight REAL,
 graded_at TEXT,
 removed_at TEXT
) STRICT;
CREATE INDEX grades_activity ON grades(activity_id);`;

const removedView = `
CREATE VIEW removed_items(source, id, course_id, name, removed_at) AS
 SELECT 'courses', id, id, fullname, removed_at FROM courses WHERE removed_at IS NOT NULL
 UNION ALL
 SELECT 'activities', id, course_id, name, removed_at FROM activities WHERE removed_at IS NOT NULL
 UNION ALL
 SELECT 'grades', g.id, a.course_id, coalesce(g.name,a.name), g.removed_at FROM grades g
 JOIN activities a ON a.id=g.activity_id WHERE g.removed_at IS NOT NULL
 UNION ALL
 SELECT 'materials', id, course_id, name, removed_at FROM materials WHERE removed_at IS NOT NULL
 UNION ALL
 SELECT 'forums', id, course_id, name, removed_at FROM forums WHERE removed_at IS NOT NULL
 UNION ALL
 SELECT 'discussions', d.id, f.course_id, d.title, d.removed_at FROM discussions d
 JOIN forums f ON f.id=d.forum_id WHERE d.removed_at IS NOT NULL;

${['courses', 'activities', 'grades', 'materials', 'forums', 'discussions']
  .map(
    (table) =>
      `CREATE INDEX IF NOT EXISTS removed_${table} ON ${table}(removed_at) WHERE removed_at IS NOT NULL;`,
  )
  .join('\n')}
`;
export const migrateV4 = removedView + 'PRAGMA user_version=5;';

// SQLite STRICT: UTC dates are ISO 8601 text. Flags are constrained integers.
export const schemaV5 = `
CREATE TABLE courses (
 id INTEGER PRIMARY KEY,
 fullname TEXT NOT NULL,
 shortname TEXT NOT NULL,
 academic_year TEXT,
 semester INTEGER,
 removed_at TEXT
) STRICT;

${activityTables}

CREATE TABLE materials (
 id INTEGER PRIMARY KEY,
 course_id INTEGER NOT NULL REFERENCES courses(id),
 file_key TEXT NOT NULL UNIQUE,
 name TEXT NOT NULL,
 section TEXT,
 file_type TEXT,
 file_size INTEGER,
 local_path TEXT,
 sha256 TEXT,
 modified_at TEXT,
 removed_at TEXT
) STRICT;

CREATE TABLE forums (
 id INTEGER PRIMARY KEY,
 course_id INTEGER NOT NULL REFERENCES courses(id),
 name TEXT NOT NULL,
 type TEXT NOT NULL,
 removed_at TEXT
) STRICT;

CREATE TABLE discussions (
 id INTEGER PRIMARY KEY,
 forum_id INTEGER NOT NULL REFERENCES forums(id),
 title TEXT NOT NULL,
 author TEXT,
 content TEXT,
 created_at TEXT,
 modified_at TEXT,
 removed_at TEXT
) STRICT;

CREATE TABLE notifications (
 id INTEGER PRIMARY KEY,
 course_id INTEGER REFERENCES courses(id),
 type TEXT NOT NULL,
 title TEXT NOT NULL,
 message TEXT NOT NULL,
 created_at TEXT NOT NULL,
 sent_at TEXT,
 is_read INTEGER NOT NULL DEFAULT 0 CHECK(is_read IN (0,1))
) STRICT;

CREATE TABLE preferences (
 key TEXT PRIMARY KEY,
 value TEXT NOT NULL
) STRICT;

CREATE TABLE sync_status (
 id INTEGER PRIMARY KEY,
 course_id INTEGER REFERENCES courses(id),
 source TEXT NOT NULL,
 last_attempt TEXT NOT NULL,
 last_success TEXT,
 status TEXT NOT NULL CHECK(status IN ('success','partial','error')),
 error_message TEXT,
 UNIQUE(course_id,source)
) STRICT;
CREATE UNIQUE INDEX global_sync ON sync_status(source) WHERE course_id IS NULL;
CREATE INDEX files_course ON materials(course_id);
CREATE INDEX forums_course ON forums(course_id);
CREATE INDEX discussions_forum ON discussions(forum_id);
CREATE INDEX notifications_course ON notifications(course_id);
PRAGMA application_id=1296257106;
${migrateV4}
`;

const prepareGrades = `
ALTER TABLE grades RENAME TO old_grades;
DROP INDEX grades_course;
`;

// Preserve standalone Moodle grade items as activities keyed by the grade item ID.
const copyGrades = `
INSERT INTO activities(course_id,moodle_id,type,name,removed_at)
 SELECT course_id,id,'manual',name,removed_at FROM old_grades WHERE activity_id IS NULL;
INSERT INTO grades(id,activity_id,name,grade,max_grade,weight,graded_at,removed_at)
 SELECT g.id,coalesce(g.activity_id,a.id),g.name,g.grade,g.max_grade,g.weight,g.graded_at,g.removed_at
 FROM old_grades g LEFT JOIN activities a
 ON a.course_id=g.course_id AND a.type='manual' AND a.moodle_id=g.id;
DROP TABLE old_grades;
PRAGMA user_version=3;
`;

export const migrateV1 = `
${prepareGrades}
${activityTables}
INSERT INTO activities(course_id,moodle_id,type,name,description,opens_at,due_date,cutoff_date,extension_date,status,submitted_at,removed_at)
 SELECT course_id,id,'assignment',name,description,opens_at,due_date,cutoff_date,extension_date,submission_status,submitted_at,removed_at FROM assignments;
INSERT INTO activities(course_id,moodle_id,type,name,opens_at,due_date,attempts_count,status,removed_at)
 SELECT course_id,id,'quiz',name,opens_at,closes_at,attempts_count,status,removed_at FROM quizzes;

ALTER TABLE old_grades ADD COLUMN activity_id INTEGER;
UPDATE old_grades SET activity_id=(
 SELECT id FROM activities WHERE course_id=old_grades.course_id
 AND type=CASE WHEN old_grades.quiz_id IS NOT NULL THEN 'quiz' ELSE 'assignment' END
 AND moodle_id=coalesce(old_grades.assignment_id,old_grades.quiz_id)
);
${copyGrades}
DROP TABLE assignments;
DROP TABLE quizzes;
`;

export const migrateV2 = `
${prepareGrades}
ALTER TABLE activities RENAME TO old_activities;
${activityTables}
INSERT INTO activities SELECT * FROM old_activities;
${copyGrades}
DROP TABLE old_activities;
`;

export const migrateV3 = `
ALTER TABLE courses DROP COLUMN is_favorite;
ALTER TABLE courses DROP COLUMN is_ignored;
PRAGMA user_version=4;
`;

export const migrateV5 = `DROP VIEW removed_items;
ALTER TABLE activities ADD COLUMN modified_at TEXT
 CHECK(attempts_count IS NULL OR type='quiz')
 CHECK(opens_at IS NULL OR due_date IS NULL OR opens_at<=due_date)
 CHECK(opens_at IS NULL OR cutoff_date IS NULL OR opens_at<=cutoff_date);

ALTER TABLE grades RENAME TO previous_grades;
CREATE TABLE grades (
 id INTEGER PRIMARY KEY,
 activity_id INTEGER NOT NULL REFERENCES activities(id),
 name TEXT,
 grade REAL,
 max_grade REAL,
 weight REAL,
 graded_at TEXT,
 removed_at TEXT
) STRICT;
INSERT INTO grades SELECT g.id,g.activity_id,NULLIF(g.name,a.name),g.grade,g.max_grade,g.weight,g.graded_at,g.removed_at
 FROM previous_grades g JOIN activities a ON a.id=g.activity_id;
DROP TABLE previous_grades;
CREATE INDEX grades_activity ON grades(activity_id);

ALTER TABLE notifications RENAME TO previous_notifications;
CREATE TABLE notifications (
 id INTEGER PRIMARY KEY,
 course_id INTEGER REFERENCES courses(id),
 event_key TEXT NOT NULL UNIQUE CHECK(length(trim(event_key))>0),
 type TEXT NOT NULL,
 title TEXT NOT NULL,
 message TEXT NOT NULL,
 created_at TEXT NOT NULL,
 sent_at TEXT,
 read_at TEXT
) STRICT;
INSERT INTO notifications SELECT id,course_id,'legacy:'||id,type,title,message,created_at,sent_at,
 CASE WHEN is_read=1 THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') END FROM previous_notifications;
DROP TABLE previous_notifications;
CREATE INDEX notifications_course ON notifications(course_id);

ALTER TABLE sync_status ADD COLUMN duration_ms INTEGER CHECK(duration_ms>=0);
ALTER TABLE sync_status ADD COLUMN changes_count INTEGER CHECK(changes_count>=0);
ALTER TABLE materials ADD COLUMN download_root TEXT;
ALTER TABLE materials ADD COLUMN downloaded_modified INTEGER;
ALTER TABLE materials ADD COLUMN downloaded_at TEXT;

${removedView}
CREATE VIEW pending_activities AS
 SELECT a.id,a.course_id,a.type,a.name,a.status,a.opens_at,
 coalesce(a.extension_date,a.due_date) AS deadline
 FROM activities a JOIN courses c ON c.id=a.course_id
 WHERE a.removed_at IS NULL AND c.removed_at IS NULL AND a.type!='manual'
 AND a.submitted_at IS NULL AND coalesce(a.status,'') NOT IN ('entregue','finished','abandoned');

CREATE VIEW upcoming_deadlines AS
 SELECT * FROM pending_activities WHERE julianday(deadline)>=julianday('now')
 ORDER BY julianday(deadline),id;

CREATE VIEW unread_notifications AS
 SELECT id,course_id,type,title,message,created_at,sent_at FROM notifications
 WHERE read_at IS NULL ORDER BY created_at DESC,id DESC;

CREATE VIEW course_grades AS
 SELECT a.course_id,g.id,g.activity_id,coalesce(g.name,a.name) AS name,
 g.grade,g.max_grade,g.weight,g.graded_at
 FROM grades g JOIN activities a ON a.id=g.activity_id JOIN courses c ON c.id=a.course_id
 WHERE g.removed_at IS NULL AND a.removed_at IS NULL AND c.removed_at IS NULL;
PRAGMA user_version=6;`;
export const schemaV6 = schemaV5 + migrateV5;
export const schema = schemaV6 + migrateV6;
