import { notificationTriggers } from './triggers.js';
export const documentSchema = `
ALTER TABLE materials ADD COLUMN indexed_at TEXT;
ALTER TABLE materials ADD COLUMN indexed_hash TEXT;
ALTER TABLE materials ADD COLUMN index_status TEXT NOT NULL DEFAULT 'pending'
 CHECK(index_status IN ('pending','indexed','error','needs_ocr'));
CREATE TABLE document_pages (
 id INTEGER PRIMARY KEY,
 material_id INTEGER NOT NULL REFERENCES materials(id) ON DELETE CASCADE,
 page_number INTEGER NOT NULL CHECK(page_number>0),
 content TEXT NOT NULL,
 UNIQUE(material_id,page_number)
) STRICT;
PRAGMA user_version=8;
`;
export const searchSchema = `
CREATE VIRTUAL TABLE page_search USING fts5(
 content, content='document_pages', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER page_insert AFTER INSERT ON document_pages BEGIN
 INSERT INTO page_search(rowid,content) VALUES(new.id,new.content);
END;
CREATE TRIGGER page_delete AFTER DELETE ON document_pages BEGIN
 INSERT INTO page_search(page_search,rowid,content) VALUES('delete',old.id,old.content);
END;
CREATE TRIGGER page_update AFTER UPDATE ON document_pages BEGIN
 INSERT INTO page_search(page_search,rowid,content) VALUES('delete',old.id,old.content);
 INSERT INTO page_search(rowid,content) VALUES(new.id,new.content);
END;
INSERT INTO page_search(page_search) VALUES('rebuild');
PRAGMA user_version=9;
`;
export const schema = `
CREATE TABLE courses (
 id INTEGER PRIMARY KEY,
 fullname TEXT NOT NULL,
 shortname TEXT NOT NULL,
 academic_year TEXT,
 semester INTEGER,
 removed_at TEXT
) STRICT;

CREATE TABLE activities (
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
 modified_at TEXT,
 CHECK(attempts_count IS NULL OR type='quiz'),
 CHECK(opens_at IS NULL OR due_date IS NULL OR opens_at<=due_date),
 CHECK(opens_at IS NULL OR cutoff_date IS NULL OR opens_at<=cutoff_date),
 CHECK(type NOT IN ('assignment','quiz') OR moodle_id IS NOT NULL),
 UNIQUE(course_id,type,moodle_id)
) STRICT;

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
,
 download_root TEXT,
 downloaded_modified INTEGER,
 downloaded_at TEXT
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
 duration_ms INTEGER CHECK(duration_ms>=0),
 changes_count INTEGER CHECK(changes_count>=0),
 UNIQUE(course_id,source)
) STRICT;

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

CREATE UNIQUE INDEX global_sync ON sync_status(source) WHERE course_id IS NULL;

CREATE INDEX files_course ON materials(course_id);

CREATE INDEX forums_course ON forums(course_id);

CREATE INDEX discussions_forum ON discussions(forum_id);

CREATE INDEX removed_courses ON courses(removed_at) WHERE removed_at IS NOT NULL;

CREATE INDEX removed_activities ON activities(removed_at) WHERE removed_at IS NOT NULL;

CREATE INDEX removed_materials ON materials(removed_at) WHERE removed_at IS NOT NULL;

CREATE INDEX removed_forums ON forums(removed_at) WHERE removed_at IS NOT NULL;

CREATE INDEX removed_discussions ON discussions(removed_at) WHERE removed_at IS NOT NULL;

CREATE INDEX grades_activity ON grades(activity_id);

CREATE INDEX notifications_course ON notifications(course_id);

CREATE INDEX removed_grades ON grades(removed_at) WHERE removed_at IS NOT NULL;

CREATE INDEX notifications_unread ON notifications(id) WHERE read_at IS NULL;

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

${notificationTriggers}
PRAGMA application_id=1296257106;
${documentSchema}
${searchSchema}
`;
